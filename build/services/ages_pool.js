"use strict";
var __awaiter = (this && this.__awaiter) || function (thisArg, _arguments, P, generator) {
    function adopt(value) { return value instanceof P ? value : new P(function (resolve) { resolve(value); }); }
    return new (P || (P = Promise))(function (resolve, reject) {
        function fulfilled(value) { try { step(generator.next(value)); } catch (e) { reject(e); } }
        function rejected(value) { try { step(generator["throw"](value)); } catch (e) { reject(e); } }
        function step(result) { result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected); }
        step((generator = generator.apply(thisArg, _arguments || [])).next());
    });
};
var _a, _b, _c, _d, _e;
Object.defineProperty(exports, "__esModule", { value: true });
exports.agesConnectionPool = exports.AgesConnectionPool = void 0;
exports.resolveBackendConfiguration = resolveBackendConfiguration;
exports.chooseLeastLoadedBackend = chooseLeastLoadedBackend;
exports.resolveIisAppPoolName = resolveIisAppPoolName;
require("dotenv/config");
const child_process_1 = require("child_process");
const node_crypto_1 = require("node:crypto");
const fs_1 = require("fs");
const node_net_1 = require("node:net");
const util_1 = require("util");
const timing_store_1 = require("./timing_store");
const logger_1 = require("../utils/logger");
const AGES_BASE_URL = (_a = process.env.HAAGES) !== null && _a !== void 0 ? _a : "http://localhost/ages";
const ASP_NET_SESSION_COOKIE = "ASP.NET_SessionId";
const AGES_TOKEN_HEADER = "AGES_TOKEN";
const AGES_API_KEY_HEADER = "X-AGES-API-Key";
const WARMUP_TIMEOUT_MS = 50000;
const WARMUP_MAX_ATTEMPTS = 2;
const AGES_WARMUP_STARTING_RESPONSE = "Warmingup";
const PING_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_MINI_SLOTS = 5;
const DEFAULT_BIGB_SLOTS = 5;
const INITIAL_MINI_SLOTS = getEnvSlotCount("slots_mini", DEFAULT_MINI_SLOTS);
const INITIAL_BIGB_SLOTS = getEnvSlotCount("slots_bigb", DEFAULT_BIGB_SLOTS);
const MAX_MINI_SLOTS = getEnvMaxSlotCount("slots_mini_max", INITIAL_MINI_SLOTS);
const MAX_BIGB_SLOTS = getEnvMaxSlotCount("slots_bigb_max", INITIAL_BIGB_SLOTS);
const ADAPTIVE_SLOT_HOLD_MS = getEnvDurationMinutes("slots_adaptive_hold_minutes", 30) * 60 * 1000;
const ADAPTIVE_SWEEP_INTERVAL_MS = 60 * 1000;
const ERROR_DEBUG_DETAILS = isConfigEnabled("ERROR_DEBUG_DETAILS", true);
const AGES_SSH_HOST = (_b = process.env.AGES_SSH_HOST) !== null && _b !== void 0 ? _b : getHostFromUrl(AGES_BASE_URL);
const AGES_SSH_USER = (_c = process.env.AGES_SSH_USER) !== null && _c !== void 0 ? _c : "";
const AGES_SSH_KEY_PATH = (_d = process.env.AGES_SSH_KEY_PATH) !== null && _d !== void 0 ? _d : "/run/secrets/ch09-brk-iis/ch09_brk_iis";
const AGES_SSH_RESTART_COMMAND = (_e = process.env.AGES_SSH_RESTART_COMMAND) !== null && _e !== void 0 ? _e : "powershell -NoProfile -ExecutionPolicy Bypass -Command \"iisreset /restart\"";
const AGES_IIS_RESTART_COOLDOWN_MS = getEnvDurationSeconds("AGES_IIS_RESTART_COOLDOWN_SECONDS", 300) * 1000;
const AGES_SSH_COMMAND_TIMEOUT_MS = getEnvDurationSeconds("AGES_SSH_COMMAND_TIMEOUT_SECONDS", 30) * 1000;
const RECOVERY_DELAYS_MINUTES = [5, 30, 60];
const execFileAsync = (0, util_1.promisify)(child_process_1.execFile);
const initialEndpoints = createInitialEndpoints();
class AgesConnectionPool {
    constructor(baseUrl = AGES_BASE_URL, endpoints = initialEndpoints, backendConfiguration = resolveBackendConfiguration(process.env, baseUrl), options = {}) {
        var _a, _b, _c, _d, _e;
        this.baseUrl = baseUrl;
        this.slots = [];
        this.backendStates = new Map();
        this.failedSlotRecycles = new Map();
        this.scheduledBackendRecycles = new Set();
        this.recovery = new Map();
        this.nextSlotId = 1;
        this.nextSlotIndex = 0;
        this.pingSweepRunning = false;
        this.agesHostRestartRunning = false;
        this.legacyMaintenanceRecoveryScheduled = false;
        this.legacyMaintenanceRecoveryRunning = false;
        this.agesHostRestartCooldownUntil = 0;
        this.initialWarmupFinished = false;
        this.liveTimings = new Map();
        this.slotWaiters = {
            bigb: [],
            mini: []
        };
        this.growPromises = {};
        const timingStorePath = (_a = options.timingStorePath) !== null && _a !== void 0 ? _a : process.env.BROKER_TIMINGS_DB_PATH;
        if (!timingStorePath && process.env.NODE_ENV === "production") {
            throw new Error("BROKER_TIMINGS_DB_PATH is required in production");
        }
        this.timingStore = new timing_store_1.TimingStore(timingStorePath);
        this.backendConfiguration = backendConfiguration;
        backendConfiguration.backends.forEach((backend) => this.backendStates.set(backend.id, { state: "active" }));
        this.drainTimeoutMs = (_b = options.drainTimeoutMs) !== null && _b !== void 0 ? _b : getEnvDurationSeconds("AGES_BACKEND_DRAIN_TIMEOUT_SECONDS", 120) * 1000;
        this.pollMs = (_c = options.pollMs) !== null && _c !== void 0 ? _c : 250;
        this.recycleExecutor = (_d = options.recycleExecutor) !== null && _d !== void 0 ? _d : ((id) => this.recycleBackendAppPool(id));
        this.recoveryNow = (_e = options.recoveryNow) !== null && _e !== void 0 ? _e : Date.now;
        endpoints.forEach((item) => this.slots.push(this.createSlot(item.kind, false)));
    }
    warmUp() {
        return __awaiter(this, arguments, void 0, function* (reason = "warmup requested") {
            if (this.isDualHostRestartRunning())
                throw new Error("IIS restart is running");
            if (this.legacyMaintenanceRecoveryRunning)
                throw new Error("Cannot warm up during legacy maintenance recovery");
            return this.startWarmUp(reason);
        });
    }
    startWarmUp(reason) {
        return __awaiter(this, void 0, void 0, function* () {
            if (this.lifecycle)
                throw new Error(`Cannot warm up while backend ${this.lifecycle.id} is recycling`);
            if (this.warmupPromise) {
                return this.warmupPromise;
            }
            this.warmupPromise = this.runWarmUp({ resetBeforeStart: true, resetReason: reason }).finally(() => {
                this.warmupPromise = undefined;
            });
            return this.warmupPromise;
        });
    }
    runWarmUp() {
        return __awaiter(this, arguments, void 0, function* (options = {}) {
            var _a;
            this.initialWarmupFinished = false;
            const warmupSlots = [...this.slots];
            this.backendStates.forEach((backend) => { backend.state = "draining"; });
            try {
                yield this.waitForDrain(warmupSlots, "global warmup");
            }
            catch (error) {
                this.backendStates.forEach((backend) => { backend.state = "degraded"; backend.lastError = formatError(error); });
                throw error;
            }
            this.backendStates.forEach((backend) => { backend.state = "warming"; });
            if (options.resetBeforeStart) {
                yield this.resetPoolForWarmup((_a = options.resetReason) !== null && _a !== void 0 ? _a : "warmup requested");
            }
            (0, logger_1.log)([
                `warmup start`,
                `n=${this.slots.length}`,
                `mini=${this.slots.filter((slot) => slot.kind === "mini").length}`,
                `BigBoy=${this.slots.filter((slot) => slot.kind === "bigb").length}`,
                `host=${getHostFromUrl(this.baseUrl) || "unknown"}`,
                `proto=${getProtocolFromUrl(this.baseUrl) || "unknown"}`,
                `ssh=${AGES_SSH_HOST || "unset"}`
            ].join(" | "));
            const miniSlots = warmupSlots.filter((slot) => slot.kind === "mini");
            const bigBoySlots = warmupSlots.filter((slot) => slot.kind === "bigb");
            const initializationOrder = [];
            for (let index = 0; index < Math.max(miniSlots.length, bigBoySlots.length); index++) {
                if (miniSlots[index])
                    initializationOrder.push(miniSlots[index]);
                if (bigBoySlots[index])
                    initializationOrder.push(bigBoySlots[index]);
            }
            for (const slot of initializationOrder) {
                yield this.initializeSlot(slot);
                if (slot.status === "starting") {
                    (0, logger_1.log)(`warmup slot starting | ${this.formatSlot(slot)}`);
                    continue;
                }
                if (slot.status !== "ready") {
                    (0, logger_1.warn)([
                        `warmup slot fail`,
                        this.formatSlot(slot),
                        `err=${slot.lastError ? "upstream-error" : "unknown"}`
                    ].join(" | "));
                    continue;
                }
                this.notifySlotWaiters(slot.kind);
            }
            this.initialWarmupFinished = warmupSlots.every((slot) => slot.status === "ready");
            this.backendStates.forEach((backend, id) => {
                const failed = warmupSlots.find((slot) => slot.backendId === id && slot.status !== "ready");
                backend.state = failed && this.backendConfiguration.mode === "dual" ? "degraded" : "active";
                backend.lastError = failed === null || failed === void 0 ? void 0 : failed.lastError;
            });
            this.notifySlotWaiters("mini");
            this.notifySlotWaiters("bigb");
            return this.getSummary();
        });
    }
    getSummary() {
        const slots = this.slots.map((slot) => ({
            id: slot.id,
            backendId: slot.backendId,
            kind: slot.kind,
            status: slot.status,
            lastStatusCode: slot.lastStatusCode,
            lastInitializedAt: slot.lastInitializedAt,
            lastError: slot.lastError,
            lastEndpoint: slot.lastEndpoint,
            lastUsedAt: slot.lastUsedAt,
            lastResponsePreview: slot.lastResponsePreview,
            lastResponseBody: slot.lastResponseBody,
            warmupResponse: slot.warmupResponse,
            agesToken: slot.agesToken,
            aspNetSessionId: slot.aspNetSessionId,
            inUse: slot.inUse,
            dynamic: slot.dynamic,
            holdUntil: slot.holdUntil ? new Date(slot.holdUntil).toISOString() : undefined
        }));
        return {
            baseUrl: this.baseUrl,
            mode: this.backendConfiguration.mode,
            backends: this.backendConfiguration.backends.map((backend) => (Object.assign(Object.assign(Object.assign({}, backend), { slots: this.slots.filter((slot) => slot.backendId === backend.id).length, ready: this.slots.filter((slot) => slot.backendId === backend.id && slot.status === "ready").length }), this.backendStates.get(backend.id)))),
            size: this.slots.length,
            ready: this.slots.filter((slot) => slot.status === "ready").length,
            warming: this.slots.filter((slot) => slot.status === "warming").length,
            error: this.slots.filter((slot) => slot.status === "error").length,
            config: {
                adaptiveHoldMinutes: ADAPTIVE_SLOT_HOLD_MS / 60 / 1000,
                mini: this.getKindSummary("mini"),
                bigb: this.getKindSummary("bigb")
            },
            iisRestart: {
                running: this.agesHostRestartRunning,
                cooldownSeconds: AGES_IIS_RESTART_COOLDOWN_MS / 1000,
                lastStartedAt: this.lastAgesHostRestartStartedAt,
                lastFinishedAt: this.lastAgesHostRestartFinishedAt,
                cooldownUntil: this.agesHostRestartCooldownUntil > Date.now()
                    ? new Date(this.agesHostRestartCooldownUntil).toISOString()
                    : undefined
            },
            slots
        };
    }
    getTimingLog(cursor, filters = {}) {
        const page = this.timingStore.page(cursor, filters);
        if (cursor !== undefined || this.liveTimings.size === 0)
            return page;
        const liveRows = [...this.liveTimings.values()]
            .filter(trace => (0, timing_store_1.matchesTimingFilters)(trace, filters))
            .sort((left, right) => right.brokerInAt.localeCompare(left.brokerInAt) || right.id.localeCompare(left.id))
            .slice(0, timing_store_1.TimingStore.PAGE_SIZE)
            .map(trace => (Object.assign({}, trace)));
        return Object.assign(Object.assign({}, page), { liveRows });
    }
    clearTimingLog() {
        const cleared = this.timingStore.clear();
        this.liveTimings.clear();
        return {
            status: "ok",
            cleared
        };
    }
    closeTimingStore() { this.timingStore.close(); }
    request(slotId_1, endpoint_1) {
        return __awaiter(this, arguments, void 0, function* (slotId, endpoint, init = {}) {
            const slot = this.getSlot(slotId);
            if (!this.isBackendActive(slot))
                throw new Error(`Backend ${slot.backendId} is not active`);
            const response = yield fetch(this.resolveSlotEndpoint(slot, endpoint), Object.assign(Object.assign({}, init), { headers: this.buildSessionHeaders(slot, init.headers) }));
            this.captureSessionState(slot, response);
            return response;
        });
    }
    startPingMonitor() {
        var _a, _b;
        if (this.pingMonitor) {
            return;
        }
        this.pingMonitor = setInterval(() => {
            void this.runPingSweep();
        }, PING_INTERVAL_MS);
        (_b = (_a = this.pingMonitor).unref) === null || _b === void 0 ? void 0 : _b.call(_a);
        this.startAdaptiveSweep();
    }
    recycleSlotByReference(slotReference) {
        return __awaiter(this, void 0, void 0, function* () {
            const slot = this.getSlotByReference(slotReference);
            if (!this.isBackendActive(slot))
                throw new Error(`Backend ${slot.backendId} is not active`);
            slot.lastError = "manual recycle requested";
            yield this.recycleSlot(slot, this.resolveSlotEndpoint(slot, this.buildFunctionEndpoint(slot.kind, "manual")));
            return this.getSummary();
        });
    }
    restartAgesHostManually() {
        return __awaiter(this, void 0, void 0, function* () {
            if (this.backendConfiguration.mode === "dual") {
                return { status: "error", host: AGES_SSH_HOST, reason: "global_iis_restart_disabled_in_dual_mode" };
            }
            const reason = "manual_iis_restart";
            const restarted = yield this.restartAgesHost(reason);
            return {
                status: restarted ? "ok" : "error",
                host: AGES_SSH_HOST,
                reason
            };
        });
    }
    drainAndRecycleBackend(reference) {
        return __awaiter(this, void 0, void 0, function* () {
            if (this.backendConfiguration.mode !== "dual")
                throw new Error("Directed recycle requires dual mode");
            if (this.isDualHostRestartRunning())
                throw new Error("IIS restart is running");
            const id = reference.trim().toUpperCase();
            const backend = this.backendStates.get(id);
            if (!backend || id === "legacy")
                throw new Error(`Unknown AGES backend ${reference}`);
            if (this.warmupPromise)
                throw new Error("Global warmup is running");
            if (this.lifecycle) {
                if (this.lifecycle.id === id)
                    return this.lifecycle.promise;
                throw new Error(`Backend ${this.lifecycle.id} is already recycling`);
            }
            const peer = this.backendConfiguration.backends.find((item) => item.id !== id);
            if (!this.hasReadyPeer(id)) {
                throw new Error(`Peer backend ${peer.id} is not active and ready`);
            }
            const promise = this.runDirectedRecycle(id, backend).finally(() => { this.lifecycle = undefined; });
            this.lifecycle = { id, promise };
            return promise;
        });
    }
    proxyCall(kind_1, functionName_1) {
        return __awaiter(this, arguments, void 0, function* (kind, functionName, queryString = "", init = {}, sourceIp = "", sourceIpSource = "") {
            var _a, _b, _c, _d, _e;
            const brokerInMs = Date.now();
            if (!this.hasReadySlot(kind)) {
                throw new Error(`AGES ${kind} pool is still in warmup`);
            }
            const endpoint = this.buildFunctionEndpoint(kind, functionName);
            const isInternalBeat = this.isInternalBeatEndpoint(kind, endpoint);
            const excludedSlotIds = new Set();
            let damagedSlotRetryAttempt = 0;
            while (true) {
                const attemptBrokerInMs = Date.now();
                const trace = this.createTimingTrace(kind, (_a = init.method) !== null && _a !== void 0 ? _a : "GET", endpoint, sourceIp, sourceIpSource, attemptBrokerInMs);
                trace.slotWaitStartAt = new Date().toISOString();
                let slot;
                try {
                    slot = yield this.acquireSlot(kind, {
                        allowGrow: !this.warmupPromise && !isInternalBeat,
                        baseOnly: isInternalBeat,
                        excludeSlotIds: excludedSlotIds
                    });
                }
                catch (error) {
                    trace.error = "slot_acquisition_failed";
                    this.completeTimingTrace(trace);
                    throw error;
                }
                const slotAcquiredMs = Date.now();
                const agesUrl = this.appendQueryString(this.resolveSlotEndpoint(slot, endpoint), queryString);
                trace.url = this.formatUrl(agesUrl);
                trace.slot = this.formatSlot(slot);
                trace.slotDynamic = slot.dynamic;
                trace.slotAcquiredAt = new Date(slotAcquiredMs).toISOString();
                trace.waitMs = slotAcquiredMs - brokerInMs;
                this.logProxyCall(slot, (_b = init.method) !== null && _b !== void 0 ? _b : "GET", agesUrl, sourceIp, sourceIpSource);
                const isLogin = endpoint.replace(/^\/+/, "").replace(/^~mini~\//i, "").toLowerCase() === "ologin.autorizar.ages";
                const requestHeaders = this.buildSessionHeaders(slot, init.headers, {
                    sessionTokenSource: isLogin ? "none" : "client"
                });
                let response;
                let agesStartMs = 0;
                let agesEndMs = 0;
                try {
                    try {
                        agesStartMs = Date.now();
                        trace.agesStartAt = new Date(agesStartMs).toISOString();
                        response = yield fetch(agesUrl, Object.assign(Object.assign({}, init), { headers: requestHeaders }));
                        agesEndMs = Date.now();
                        trace.agesEndAt = new Date(agesEndMs).toISOString();
                        trace.agesMs = agesEndMs - agesStartMs;
                    }
                    catch (error) {
                        agesEndMs = Date.now();
                        trace.agesEndAt = new Date(agesEndMs).toISOString();
                        trace.agesMs = agesStartMs ? agesEndMs - agesStartMs : undefined;
                        trace.error = "upstream_request_failed";
                        slot.lastError = formatError(error);
                        this.logProxyError(slot, (_c = init.method) !== null && _c !== void 0 ? _c : "GET", agesUrl, sourceIp, sourceIpSource, {
                            error,
                            requestHeaders,
                            requestBodySize: getBodySize(init.body)
                        });
                        throw error;
                    }
                    this.captureSessionState(slot, response);
                    slot.lastStatusCode = response.status;
                    const body = Buffer.from(yield response.arrayBuffer());
                    trace.status = response.status;
                    trace.bytes = body.length;
                    if (!isInternalBeat) {
                        this.recordSlotUse(slot, agesUrl, body);
                    }
                    if (response.status >= 400) {
                        this.logProxyError(slot, (_d = init.method) !== null && _d !== void 0 ? _d : "GET", agesUrl, sourceIp, sourceIpSource, {
                            status: response.status,
                            responseHeaders: this.responseHeadersToObject(response.headers),
                            responsePreview: this.previewBody(body),
                            requestHeaders,
                            requestBodySize: getBodySize(init.body)
                        });
                    }
                    if (response.status === 503) {
                        if (this.backendConfiguration.mode === "dual") {
                            void this.recoverBackendAutomatically(slot.backendId).catch((error) => (0, logger_1.warn)(`backend recycle fail | err=${safeErrorName(error)}`));
                        }
                        else {
                            yield this.restartAgesHost(this.isDllInitError(response.status, body) ? "dll_init_error" : "ages_503");
                        }
                    }
                    const avfpInvalidObjectReason = this.getAvfpInvalidObjectReason(body);
                    if (avfpInvalidObjectReason) {
                        excludedSlotIds.add(slot.id);
                        damagedSlotRetryAttempt += 1;
                        slot.agesToken = "";
                        slot.lastError = avfpInvalidObjectReason;
                        slot.status = "error";
                        trace.error = "upstream_invalid_object";
                        this.logProxyError(slot, (_e = init.method) !== null && _e !== void 0 ? _e : "GET", agesUrl, sourceIp, sourceIpSource, {
                            status: response.status,
                            responseHeaders: this.responseHeadersToObject(response.headers),
                            responsePreview: this.previewBody(body),
                            requestHeaders,
                            requestBodySize: getBodySize(init.body)
                        });
                        const hasExistingRetrySlot = this.hasAvailableAlternateSlot(kind, excludedSlotIds, isInternalBeat);
                        const shouldGrowAdaptiveRetrySlot = !hasExistingRetrySlot && this.canGrowAdaptiveRetrySlot(kind, isInternalBeat);
                        if (hasExistingRetrySlot || shouldGrowAdaptiveRetrySlot) {
                            this.recordDamagedSlotRetry(slot, avfpInvalidObjectReason, damagedSlotRetryAttempt, shouldGrowAdaptiveRetrySlot);
                            void this.recycleDamagedSlot(slot, agesUrl);
                            continue;
                        }
                        throw new Error(`${avfpInvalidObjectReason}; no alternate ${kind} slot available`);
                    }
                    const recycleReason = this.getRecycleReason(response.status, body);
                    if (recycleReason && !(this.backendConfiguration.mode === "dual" && response.status === 503)) {
                        slot.lastError = recycleReason;
                        yield this.recycleSlot(slot, agesUrl);
                    }
                    return {
                        slotId: slot.id,
                        slotKind: slot.kind,
                        backendId: slot.backendId,
                        agesUrl,
                        status: response.status,
                        headers: this.responseHeadersToObject(response.headers),
                        body,
                        traceId: trace.id,
                        traceHeaders: this.buildTraceHeaders(trace)
                    };
                }
                finally {
                    this.completeTimingTrace(trace);
                    this.releaseSlot(slot, !isInternalBeat);
                }
            }
        });
    }
    completeTraceResponse(traceId, status, bytes) {
        const trace = this.timingStore.get(traceId);
        if (!trace) {
            return undefined;
        }
        trace.status = status;
        trace.bytes = bytes;
        trace.brokerOutAt = new Date().toISOString();
        trace.totalMs = Date.parse(trace.brokerOutAt) - Date.parse(trace.brokerInAt);
        this.timingStore.upsert(trace);
        return trace;
    }
    initializeSlot(slot) {
        return __awaiter(this, void 0, void 0, function* () {
            slot.maintenanceInFlight++;
            try {
                return yield this.initializeSlotTracked(slot);
            }
            finally {
                slot.maintenanceInFlight--;
                this.trackDualMaintenanceFailure(slot);
            }
        });
    }
    initializeSlotTracked(slot) {
        return __awaiter(this, void 0, void 0, function* () {
            var _a;
            this.clearSlotForWarmup(slot);
            slot.status = "warming";
            slot.lastError = undefined;
            for (let attempt = 1; attempt <= WARMUP_MAX_ATTEMPTS; attempt++) {
                slot.lastStatusCode = undefined;
                try {
                    const response = yield this.fetchWarmup(slot);
                    slot.lastStatusCode = response.status;
                    slot.lastInitializedAt = new Date().toISOString();
                    this.captureSessionState(slot, response);
                    slot.warmupResponse = yield response.text();
                    if (response.ok && slot.agesToken && slot.aspNetSessionId) {
                        slot.status = "ready";
                        (_a = this.failedSlotRecycles.get(slot.backendId)) === null || _a === void 0 ? void 0 : _a.delete(slot.id);
                        this.logSlotReady(slot, attempt);
                        return slot.status;
                    }
                    if (!response.ok) {
                        slot.status = "error";
                        slot.lastError = `warmup returned status ${response.status}`;
                    }
                    else if (slot.warmupResponse.trim() === AGES_WARMUP_STARTING_RESPONSE) {
                        if (attempt === WARMUP_MAX_ATTEMPTS) {
                            slot.status = "starting";
                            return slot.status;
                        }
                        slot.status = "warming";
                    }
                    else {
                        slot.status = "error";
                        slot.lastError = `AGES did not return ${AGES_TOKEN_HEADER} and ${ASP_NET_SESSION_COOKIE}`;
                    }
                }
                catch (error) {
                    slot.status = "error";
                    slot.lastInitializedAt = new Date().toISOString();
                    slot.lastError = error instanceof Error ? error.message : String(error);
                }
                if (attempt < WARMUP_MAX_ATTEMPTS) {
                    this.logSlotRetry(slot, attempt + 1);
                }
            }
            this.logSlotError(slot);
            if (slot.lastStatusCode === 503)
                this.scheduleLegacyMaintenanceRecovery();
            return slot.status;
        });
    }
    scheduleLegacyMaintenanceRecovery() {
        if (this.backendConfiguration.mode !== "legacy" || this.legacyMaintenanceRecoveryScheduled)
            return;
        this.legacyMaintenanceRecoveryScheduled = true;
        // Liberar primero el contador de mantenimiento y el warmup que originaron el 503.
        setImmediate(() => {
            void this.recoverLegacyMaintenance().catch((error) => {
                (0, logger_1.warn)(`ages maintenance recovery fail | err=${safeErrorName(error)}`);
            }).finally(() => { this.legacyMaintenanceRecoveryScheduled = false; });
        });
    }
    recoverLegacyMaintenance() {
        return __awaiter(this, void 0, void 0, function* () {
            if (this.warmupPromise)
                yield this.warmupPromise;
            if (!this.slots.some((slot) => slot.status === "error" && slot.lastStatusCode === 503))
                return;
            const backend = this.backendStates.get("legacy");
            const previousState = backend.state;
            this.legacyMaintenanceRecoveryRunning = true;
            backend.state = "draining";
            let restarted = false;
            try {
                yield this.waitForDrain(this.slots, "legacy maintenance recovery");
                restarted = yield this.restartAgesHost("ages_503_maintenance");
            }
            finally {
                this.legacyMaintenanceRecoveryRunning = false;
                if (!restarted) {
                    backend.state = previousState;
                    this.notifySlotWaiters("mini");
                    this.notifySlotWaiters("bigb");
                }
            }
        });
    }
    runPingSweep() {
        return __awaiter(this, void 0, void 0, function* () {
            if (this.pingSweepRunning) {
                (0, logger_1.warn)("ping skip | err=previous sweep running");
                return;
            }
            this.pingSweepRunning = true;
            try {
                const pending = new Map(this.recovery);
                const healthy = new Set();
                for (const slot of [...this.slots]) {
                    if (yield this.pingSlot(slot))
                        healthy.add(slot);
                }
                for (const [target, state] of pending) {
                    // No contar un barrido que coincidió con un nuevo rescate.
                    if (this.recovery.get(target) !== state)
                        continue;
                    const slots = this.slots.filter(slot => target === "IIS" || slot.backendId === target);
                    const ok = slots.length > 0 && slots.every(slot => {
                        var _a;
                        return healthy.has(slot) && slot.status === "ready" &&
                            ((_a = this.backendStates.get(slot.backendId)) === null || _a === void 0 ? void 0 : _a.state) === "active";
                    });
                    state.healthySweeps = ok ? state.healthySweeps + 1 : 0;
                    if (state.healthySweeps >= 2) {
                        this.recovery.delete(target);
                        (0, logger_1.log)(`dual recovery reset | target=${target} | healthySweeps=2`);
                    }
                }
            }
            finally {
                this.pingSweepRunning = false;
            }
        });
    }
    pingSlot(slot) {
        return __awaiter(this, void 0, void 0, function* () {
            slot.maintenanceInFlight++;
            try {
                return yield this.pingSlotTracked(slot);
            }
            finally {
                slot.maintenanceInFlight--;
            }
        });
    }
    pingSlotTracked(slot) {
        return __awaiter(this, void 0, void 0, function* () {
            if (slot.inUse || !this.isBackendAvailableForMaintenance(slot)) {
                return false;
            }
            if (slot.status !== "ready") {
                if (slot.status === "warming") {
                    (0, logger_1.warn)([
                        `ping skip`,
                        this.formatSlot(slot),
                        `st=${slot.status}`
                    ].join(" | "));
                    return false;
                }
                slot.lastError = `slot status is ${slot.status}`;
                (0, logger_1.warn)([
                    `ping recycle`,
                    this.formatSlot(slot),
                    `st=${slot.status}`
                ].join(" | "));
                yield this.recycleSlot(slot, this.resolveSlotEndpoint(slot, this.buildFunctionEndpoint(slot.kind, "ping")));
                return false;
            }
            const pingUrl = this.resolveSlotEndpoint(slot, this.buildFunctionEndpoint(slot.kind, "ping"));
            try {
                const response = yield this.fetchWithTimeout(pingUrl, {
                    method: "GET",
                    headers: this.buildSessionHeaders(slot)
                });
                this.captureSessionState(slot, response);
                slot.lastStatusCode = response.status;
                if (response.status === 200) {
                    return true;
                }
                slot.lastError = `ping returned status ${response.status}`;
                yield this.recycleSlot(slot, pingUrl);
            }
            catch (error) {
                slot.lastError = error instanceof Error ? error.message : String(error);
                yield this.recycleSlot(slot, pingUrl);
            }
            return false;
        });
    }
    recycleSlot(slot, pingUrl) {
        return __awaiter(this, void 0, void 0, function* () {
            (0, logger_1.warn)([
                `recycle start`,
                this.formatSlot(slot),
                `u=${this.formatUrl(pingUrl)}`,
                `err=${slot.lastError ? "upstream-error" : "unknown"}`
            ].join(" | "));
            this.clearSlotForWarmup(slot);
            slot.status = "idle";
            const recycledStatus = yield this.initializeSlot(slot);
            if (recycledStatus === "ready") {
                this.restoreBackendHealthIfRecovered(slot.backendId);
                (0, logger_1.log)([
                    `recycle ok`,
                    this.formatSlot(slot),
                    `st=${recycledStatus}`
                ].join(" | "));
                this.notifySlotWaiters(slot.kind);
                return;
            }
            (0, logger_1.warn)([
                `recycle fail`,
                this.formatSlot(slot),
                `st=${recycledStatus}`,
                `err=${slot.lastError ? "upstream-error" : "unknown"}`
            ].join(" | "));
        });
    }
    trackDualMaintenanceFailure(slot) {
        var _a, _b;
        if (this.backendConfiguration.mode !== "dual")
            return;
        if (slot.status !== "ready" && slot.backendId !== "legacy") {
            for (const target of [slot.backendId, "IIS"]) {
                const state = this.recovery.get(target);
                if (state)
                    state.healthySweeps = 0;
            }
        }
        if (slot.status === "error" && (slot.lastStatusCode === 500 || slot.lastStatusCode === 503)) {
            const failed = (_a = this.failedSlotRecycles.get(slot.backendId)) !== null && _a !== void 0 ? _a : new Set();
            failed.add(slot.id);
            this.failedSlotRecycles.set(slot.backendId, failed);
            this.scheduleBackendRecycleForFailedSlots(slot.backendId, failed.size);
        }
        else {
            (_b = this.failedSlotRecycles.get(slot.backendId)) === null || _b === void 0 ? void 0 : _b.delete(slot.id);
        }
    }
    isDualHostUnavailable() {
        const host = AGES_SSH_HOST.trim().toLowerCase();
        const backends = this.backendConfiguration.backends;
        return Boolean(host) && backends.length === 2 && backends.every(({ id, baseUrl }) => {
            const slots = this.slots.filter((slot) => slot.backendId === id);
            return getHostFromUrl(baseUrl).toLowerCase() === host && slots.length > 0 &&
                slots.every((slot) => {
                    var _a;
                    return ((_a = this.failedSlotRecycles.get(id)) === null || _a === void 0 ? void 0 : _a.has(slot.id)) &&
                        slot.status === "error" && (slot.lastStatusCode === 500 || slot.lastStatusCode === 503);
                });
        });
    }
    isDualHostRestartRunning() {
        return this.backendConfiguration.mode === "dual" && this.agesHostRestartRunning;
    }
    scheduleBackendRecycleForFailedSlots(id, failedCount) {
        if ((failedCount < 2 && !this.isDualHostUnavailable()) ||
            this.scheduledBackendRecycles.has(id) || this.lifecycle || this.isDualHostRestartRunning())
            return;
        this.scheduledBackendRecycles.add(id);
        // Esperar al warmup y liberar mantenimiento antes de iniciar el drenaje dirigido.
        setImmediate(() => {
            void (() => __awaiter(this, void 0, void 0, function* () {
                var _a, _b;
                if (this.warmupPromise)
                    yield this.warmupPromise;
                if (((_b = (_a = this.failedSlotRecycles.get(id)) === null || _a === void 0 ? void 0 : _a.size) !== null && _b !== void 0 ? _b : 0) < 2 && !this.isDualHostUnavailable())
                    return;
                yield this.recoverBackendAutomatically(id);
            }))().catch((error) => {
                (0, logger_1.warn)(`automatic backend recycle fail | backend=${id} | err=${safeErrorName(error)}`);
            }).finally(() => {
                this.scheduledBackendRecycles.delete(id);
            });
        });
    }
    hasReadyPeer(id) {
        var _a;
        const peer = this.backendConfiguration.backends.find((backend) => backend.id !== id);
        const peerSlots = this.slots.filter((slot) => slot.backendId === peer.id);
        const requiredKinds = new Set(this.slots.map((slot) => slot.kind));
        return ((_a = this.backendStates.get(peer.id)) === null || _a === void 0 ? void 0 : _a.state) === "active" &&
            peerSlots.every((slot) => slot.status === "ready") &&
            [...requiredKinds].every((kind) => peerSlots.some((slot) => slot.kind === kind && slot.status === "ready"));
    }
    attemptRecovery(target, action) {
        return __awaiter(this, void 0, void 0, function* () {
            var _a;
            const previous = this.recovery.get(target);
            if (previous && this.recoveryNow() < previous.nextAt) {
                previous.healthySweeps = 0;
                (0, logger_1.warn)(`dual recovery skip | target=${target} | attempts=${previous.attempts} | cooldownUntil=${previous.nextAt}`);
                return false;
            }
            const attempts = ((_a = previous === null || previous === void 0 ? void 0 : previous.attempts) !== null && _a !== void 0 ? _a : 0) + 1;
            const state = { attempts, nextAt: Infinity, healthySweeps: 0 };
            this.recovery.set(target, state);
            (0, logger_1.log)(`dual recovery start | target=${target} | attempt=${attempts}`);
            let completed = false;
            try {
                yield action();
                completed = true;
                return true;
            }
            finally {
                const minutes = RECOVERY_DELAYS_MINUTES[Math.min(attempts, RECOVERY_DELAYS_MINUTES.length) - 1];
                state.nextAt = this.recoveryNow() + minutes * 60000;
                (0, logger_1.log)(`dual recovery finish | target=${target} | attempt=${attempts} | cooldownUntil=${state.nextAt}`);
                if (!completed && attempts >= RECOVERY_DELAYS_MINUTES.length) {
                    void (0, logger_1.sendDebugMail)("CH09-BRK: falla persistente de AGES", `Destino: ${target}. Falló el intento ${attempts}. Próximo reintento en al menos ${minutes} minutos.`);
                }
            }
        });
    }
    recoverBackendAutomatically(id) {
        return __awaiter(this, void 0, void 0, function* () {
            if (this.warmupPromise || this.lifecycle || this.isDualHostRestartRunning())
                return this.getSummary();
            const globalFailure = this.isDualHostUnavailable();
            const backends = this.backendConfiguration.backends;
            const dualFailure = this.backendConfiguration.mode === "dual" && backends.every((backend) => {
                var _a, _b;
                return ((_b = (_a = this.failedSlotRecycles.get(backend.id)) === null || _a === void 0 ? void 0 : _a.size) !== null && _b !== void 0 ? _b : 0) >= 2 &&
                    this.slots.some((slot) => slot.backendId === backend.id && slot.status === "error");
            });
            if (globalFailure) {
                if (this.slots.some((slot) => slot.inUse || slot.maintenanceInFlight > 0))
                    return this.getSummary();
                yield this.attemptRecovery("IIS", () => __awaiter(this, void 0, void 0, function* () {
                    if (!(yield this.restartAgesHost("dual_backends_unavailable")))
                        throw new Error("IIS restart unavailable");
                }));
                return this.getSummary();
            }
            if (id === "legacy" || (!dualFailure && !this.hasReadyPeer(id)))
                return this.getSummary();
            const targets = dualFailure ? ["A", "B"] : [id];
            const promise = (() => __awaiter(this, void 0, void 0, function* () {
                for (const target of targets) {
                    // Si A está en pausa o falla, no avanzar sobre B sin confirmar A.
                    const ready = yield this.attemptRecovery(target, () => __awaiter(this, void 0, void 0, function* () { yield this.runDirectedRecycle(target, this.backendStates.get(target)); }));
                    if (!ready)
                        break;
                }
                return this.getSummary();
            }))().finally(() => { this.lifecycle = undefined; });
            this.lifecycle = { id: targets[0], promise };
            return promise;
        });
    }
    fetchWarmup(slot) {
        return __awaiter(this, void 0, void 0, function* () {
            return this.fetchWithTimeout(slot.url, {
                method: "GET",
                headers: this.buildSessionHeaders(slot, undefined, { includeInternalApiKey: true })
            });
        });
    }
    fetchWithTimeout(url, init) {
        return __awaiter(this, void 0, void 0, function* () {
            const abortController = new AbortController();
            const timeout = setTimeout(() => abortController.abort(), WARMUP_TIMEOUT_MS);
            try {
                return yield fetch(url, Object.assign(Object.assign({}, init), { signal: abortController.signal }));
            }
            finally {
                clearTimeout(timeout);
            }
        });
    }
    logSlotReady(slot, attempt) {
        var _a;
        (0, logger_1.log)([
            `ready`,
            this.formatSlot(slot),
            `u=${this.formatUrl(slot.url)}`,
            `a=${attempt}`,
            `st=${(_a = slot.lastStatusCode) !== null && _a !== void 0 ? _a : "unknown"}`
        ].join(" | "));
    }
    logProxyCall(slot, method, url, sourceIp, sourceIpSource) {
        const formattedUrl = this.formatUrl(url);
        if (formattedUrl.startsWith("/ages/~mini~/beat.ages")) {
            return;
        }
        (0, logger_1.log)([
            `proxy`,
            this.formatSlot(slot),
            `ip=${sourceIp || "unknown"}`,
            `ips=${sourceIpSource || "unknown"}`,
            `m=${method}`,
            `u=${formattedUrl}`
        ].join(" | "));
    }
    logProxyError(slot, method, url, sourceIp, sourceIpSource, detail) {
        var _a, _b, _c;
        (0, logger_1.warn)((ERROR_DEBUG_DETAILS
            ? [
                `proxy err`,
                this.formatSlot(slot),
                `ip=${sourceIp || "unknown"}`,
                `ips=${sourceIpSource || "unknown"}`,
                `m=${method}`,
                `u=${this.formatUrl(url)}`,
                `st=${(_a = detail.status) !== null && _a !== void 0 ? _a : "fetch-fail"}`,
                `rb=${(_b = detail.requestBodySize) !== null && _b !== void 0 ? _b : 0}`,
                `reqh=${this.formatHeaderNames(detail.requestHeaders)}`,
                detail.responseHeaders ? `resh=${this.formatHeaderNames(detail.responseHeaders)}` : "",
                detail.error ? `err=${safeErrorName(detail.error)}` : ""
            ]
            : [
                `proxy err`,
                this.formatSlot(slot),
                `m=${method}`,
                `u=${this.formatUrl(url)}`,
                `st=${(_c = detail.status) !== null && _c !== void 0 ? _c : "fetch-fail"}`,
                detail.error ? `err=${safeErrorName(detail.error)}` : ""
            ])
            .filter(Boolean)
            .join(" | "));
    }
    logSlotRetry(slot, nextAttempt) {
        (0, logger_1.warn)([
            `retry`,
            this.formatSlot(slot),
            `u=${this.formatUrl(slot.url)}`,
            `a=${nextAttempt}`,
            `to=${WARMUP_TIMEOUT_MS}`,
            `err=${slot.lastError ? "upstream-error" : "unknown"}`
        ].join(" | "));
    }
    logSlotError(slot) {
        var _a;
        (0, logger_1.warn)([
            `slot err`,
            this.formatSlot(slot),
            `u=${this.formatUrl(slot.url)}`,
            `st=${(_a = slot.lastStatusCode) !== null && _a !== void 0 ? _a : "unknown"}`,
            `err=${slot.lastError ? "upstream-error" : "unknown"}`
        ].join(" | "));
    }
    captureSessionState(slot, response) {
        var _a;
        const agesToken = (_a = response.headers.get(AGES_TOKEN_HEADER)) !== null && _a !== void 0 ? _a : response.headers.get("AGES-TOKEN");
        const aspNetSessionId = this.extractAspNetSessionId(response.headers);
        if (agesToken) {
            slot.agesToken = agesToken;
        }
        if (aspNetSessionId) {
            slot.aspNetSessionId = aspNetSessionId;
        }
    }
    buildSessionHeaders(slot, headers, options = {}) {
        var _a, _b, _c;
        const normalizedHeaders = this.normalizeHeaders(headers);
        const currentCookie = (_b = (_a = normalizedHeaders.Cookie) !== null && _a !== void 0 ? _a : normalizedHeaders.cookie) !== null && _b !== void 0 ? _b : "";
        delete normalizedHeaders.cookie;
        if (options.sessionTokenSource === "none") {
            delete normalizedHeaders[AGES_TOKEN_HEADER.toLowerCase()];
        }
        else if (options.sessionTokenSource !== "client") {
            normalizedHeaders[AGES_TOKEN_HEADER] = slot.agesToken;
        }
        const agesApiKey = (_c = process.env.AGES_API_KEY) !== null && _c !== void 0 ? _c : readEnvFileValue("AGES_API_KEY");
        if (options.includeInternalApiKey && agesApiKey && !hasHeader(normalizedHeaders, AGES_API_KEY_HEADER)) {
            normalizedHeaders[AGES_API_KEY_HEADER] = agesApiKey;
        }
        else if (options.includeInternalApiKey && !agesApiKey && !hasHeader(normalizedHeaders, AGES_API_KEY_HEADER)) {
            (0, logger_1.warn)(`AGES API key is not configured; ${AGES_API_KEY_HEADER} header will not be sent.`);
        }
        normalizedHeaders.Cookie = this.mergeCookies(currentCookie, `${ASP_NET_SESSION_COOKIE}=${slot.aspNetSessionId}`);
        return normalizedHeaders;
    }
    responseHeadersToObject(headers) {
        const normalizedHeaders = {};
        headers.forEach((value, key) => {
            normalizedHeaders[key] = value;
        });
        const setCookieHeaders = this.getSetCookieHeaders(headers);
        if (setCookieHeaders.length > 0) {
            normalizedHeaders["set-cookie"] = setCookieHeaders;
        }
        return normalizedHeaders;
    }
    normalizeHeaders(headers) {
        const normalizedHeaders = {};
        if (!headers) {
            return normalizedHeaders;
        }
        new Headers(headers).forEach((value, key) => {
            normalizedHeaders[key] = value;
        });
        return normalizedHeaders;
    }
    extractAspNetSessionId(headers) {
        var _a;
        const setCookieHeaders = this.getSetCookieHeaders(headers).join(",");
        const match = setCookieHeaders.match(/ASP\.NET_SessionId=([^;,\s]+)/i);
        return (_a = match === null || match === void 0 ? void 0 : match[1]) !== null && _a !== void 0 ? _a : "";
    }
    getSetCookieHeaders(headers) {
        const nodeHeaders = headers;
        const cookies = typeof nodeHeaders.getSetCookie === "function" ? nodeHeaders.getSetCookie() : [];
        const setCookie = headers.get("set-cookie");
        return setCookie ? [...cookies, setCookie] : cookies;
    }
    mergeCookies(currentCookie, sessionCookie) {
        const withoutSession = currentCookie
            .split(";")
            .map((cookie) => cookie.trim())
            .filter((cookie) => cookie && !cookie.toLowerCase().startsWith(`${ASP_NET_SESSION_COOKIE.toLowerCase()}=`));
        return [...withoutSession, sessionCookie].join("; ");
    }
    getSlot(slotId) {
        const slot = this.slots.find((item) => item.id === slotId);
        if (!slot) {
            throw new Error(`AGES pool slot ${slotId} does not exist`);
        }
        return slot;
    }
    getSlotByReference(slotReference) {
        const normalizedReference = slotReference.trim().toUpperCase();
        const idMatch = normalizedReference.match(/^S?(\d{1,2})(?:[MB])?$/);
        if (!idMatch) {
            throw new Error(`Invalid slot reference ${slotReference}`);
        }
        return this.getSlot(Number.parseInt(idMatch[1], 10));
    }
    getNextReadySlot(kind) {
        const readySlots = this.slots.filter((slot) => slot.kind === kind && slot.status === "ready" && this.isBackendRoutable(slot) && !slot.inUse);
        if (readySlots.length === 0) {
            throw new Error(`AGES ${kind} pool has no ready slots`);
        }
        const slot = readySlots[this.nextSlotIndex % readySlots.length];
        this.nextSlotIndex = (this.nextSlotIndex + 1) % readySlots.length;
        return slot;
    }
    hasReadySlot(kind) {
        const slots = this.slots.filter((slot) => slot.kind === kind);
        return slots.some((slot) => slot.status === "ready" && this.isBackendRoutable(slot));
    }
    hasAvailableAlternateSlot(kind, excludeSlotIds, baseOnly) {
        return this.slots.some((slot) => slot.kind === kind &&
            slot.status === "ready" &&
            this.isBackendRoutable(slot) &&
            !slot.inUse &&
            !excludeSlotIds.has(slot.id) &&
            (!baseOnly || !slot.dynamic));
    }
    canGrowAdaptiveRetrySlot(kind, baseOnly) {
        return !baseOnly && !this.warmupPromise && this.getSlotCount(kind) < this.getMaxSlots(kind);
    }
    acquireSlot(kind, options) {
        return __awaiter(this, void 0, void 0, function* () {
            while (true) {
                const readySlot = this.getNextAvailableSlot(kind, options.baseOnly, options.excludeSlotIds);
                if (readySlot) {
                    readySlot.inUse = true;
                    return readySlot;
                }
                if (options.allowGrow && this.getSlotCount(kind) < this.getMaxSlots(kind)) {
                    const grownSlot = yield this.growPool(kind);
                    if (grownSlot) {
                        return grownSlot;
                    }
                }
                yield this.waitForSlot(kind);
            }
        });
    }
    getNextAvailableSlot(kind, baseOnly, excludeSlotIds = new Set()) {
        const baseReadySlots = this.slots.filter((slot) => slot.kind === kind && slot.status === "ready" && this.isBackendRoutable(slot) && !slot.inUse && !slot.dynamic && !excludeSlotIds.has(slot.id));
        if (baseReadySlots.length > 0) {
            const slot = baseReadySlots[this.nextSlotIndex % baseReadySlots.length];
            this.nextSlotIndex = (this.nextSlotIndex + 1) % baseReadySlots.length;
            return slot;
        }
        if (baseOnly) {
            return undefined;
        }
        const adaptiveReadySlots = this.slots.filter((slot) => slot.kind === kind && slot.status === "ready" && this.isBackendRoutable(slot) && !slot.inUse && slot.dynamic && !excludeSlotIds.has(slot.id));
        if (adaptiveReadySlots.length === 0) {
            return undefined;
        }
        const slot = adaptiveReadySlots[this.nextSlotIndex % adaptiveReadySlots.length];
        this.nextSlotIndex = (this.nextSlotIndex + 1) % adaptiveReadySlots.length;
        return slot;
    }
    growPool(kind) {
        return __awaiter(this, void 0, void 0, function* () {
            if (this.growPromises[kind]) {
                yield this.growPromises[kind];
                return undefined;
            }
            this.growPromises[kind] = this.runGrowPool(kind).finally(() => {
                this.growPromises[kind] = undefined;
            });
            return this.growPromises[kind];
        });
    }
    runGrowPool(kind) {
        return __awaiter(this, void 0, void 0, function* () {
            if (this.isDualHostRestartRunning())
                return undefined;
            const maxSlots = this.getMaxSlots(kind);
            const kindSlots = this.slots.filter((slot) => slot.kind === kind);
            if (kindSlots.length >= maxSlots) {
                (0, logger_1.warn)(`pool grow skip | kind=${this.formatKind(kind)} | n=${kindSlots.length} | max=${maxSlots}`);
                return undefined;
            }
            const slot = this.createSlot(kind, true);
            this.slots.push(slot);
            (0, logger_1.warn)(`pool grow | ${this.formatSlot(slot)} | n=${kindSlots.length + 1} | max=${maxSlots} | hold=${ADAPTIVE_SLOT_HOLD_MS}`);
            const status = yield this.initializeSlot(slot);
            if (status !== "ready") {
                (0, logger_1.warn)(`pool grow fail | ${this.formatSlot(slot)} | st=${status} | err=${slot.lastError ? "upstream-error" : "unknown"}`);
                this.removeSlot(slot);
                return undefined;
            }
            if (!this.isBackendActive(slot)) {
                this.removeSlot(slot);
                return undefined;
            }
            slot.inUse = true;
            return slot;
        });
    }
    releaseSlot(slot, extendAdaptiveHold = true) {
        slot.inUse = false;
        if (slot.dynamic && extendAdaptiveHold) {
            slot.holdUntil = Date.now() + ADAPTIVE_SLOT_HOLD_MS;
        }
        this.notifySlotWaiters(slot.kind);
    }
    waitForSlot(kind) {
        const waiters = this.slotWaiters[kind];
        (0, logger_1.warn)([
            `pool wait`,
            `kind=${this.formatKind(kind)}`,
            `q=${waiters.length + 1}`,
            `n=${this.getSlotCount(kind)}`,
            `max=${this.getMaxSlots(kind)}`
        ].join(" | "));
        return new Promise((resolve) => {
            waiters.push(resolve);
        });
    }
    notifySlotWaiters(kind) {
        const waiters = this.slotWaiters[kind].splice(0);
        waiters.forEach((waiter) => {
            waiter();
        });
    }
    startAdaptiveSweep() {
        var _a, _b;
        if (this.adaptiveSweep) {
            return;
        }
        this.adaptiveSweep = setInterval(() => {
            this.shrinkAdaptiveSlots();
        }, ADAPTIVE_SWEEP_INTERVAL_MS);
        (_b = (_a = this.adaptiveSweep).unref) === null || _b === void 0 ? void 0 : _b.call(_a);
    }
    shrinkAdaptiveSlots() {
        const now = Date.now();
        for (const kind of ["mini", "bigb"]) {
            const minSlots = this.getInitialSlots(kind);
            const kindSlots = this.slots.filter((slot) => slot.kind === kind);
            kindSlots.forEach((slot) => {
                if (slot.dynamic && !slot.inUse && !slot.holdUntil) {
                    slot.holdUntil = now + ADAPTIVE_SLOT_HOLD_MS;
                }
            });
            const removableSlots = kindSlots.filter((slot) => { var _a; return slot.dynamic && !slot.inUse && slot.status !== "warming" && ((_a = slot.holdUntil) !== null && _a !== void 0 ? _a : 0) <= now; });
            for (const slot of removableSlots) {
                if (this.slots.filter((item) => item.kind === kind).length <= minSlots) {
                    break;
                }
                const index = this.slots.indexOf(slot);
                if (index >= 0) {
                    this.removeSlot(slot);
                    (0, logger_1.log)(`pool shrink | ${this.formatSlot(slot)} | n=${this.slots.filter((item) => item.kind === kind).length}`);
                }
            }
        }
    }
    removeSlot(slot) {
        const index = this.slots.indexOf(slot);
        if (index >= 0) {
            this.slots.splice(index, 1);
        }
    }
    createSlot(kind, dynamic) {
        const endpoint = kind === "mini" ? "/~mini~/dummy_val.ages" : "dummy_val.ages";
        const backend = chooseLeastLoadedBackend(this.backendConfiguration.backends.filter((item) => { var _a; return !dynamic || ((_a = this.backendStates.get(item.id)) === null || _a === void 0 ? void 0 : _a.state) === "active"; }), this.slots.map((slot) => slot.backendId));
        return {
            id: this.nextSlotId++,
            backendId: backend.id,
            kind,
            endpoint,
            url: resolveBackendEndpoint(backend.baseUrl, endpoint),
            warmupResponse: "",
            agesToken: "",
            aspNetSessionId: "",
            status: "idle",
            inUse: false,
            maintenanceInFlight: 0,
            dynamic,
            holdUntil: dynamic ? Date.now() + ADAPTIVE_SLOT_HOLD_MS : undefined
        };
    }
    getInitialSlots(kind) {
        return kind === "mini" ? INITIAL_MINI_SLOTS : INITIAL_BIGB_SLOTS;
    }
    getMaxSlots(kind) {
        return kind === "mini" ? MAX_MINI_SLOTS : MAX_BIGB_SLOTS;
    }
    getSlotCount(kind) {
        return this.slots.filter((slot) => slot.kind === kind).length;
    }
    createTimingTrace(kind, method, url, sourceIp, sourceIpSource, brokerInMs) {
        const trace = {
            id: this.createTraceId(),
            entryType: "proxy",
            kind,
            method,
            url: this.formatUrl(url),
            sourceIp: (0, node_net_1.isIP)(sourceIp) ? sourceIp : "",
            sourceIpSource: ["xff", "xri", "xci", "xofi", "cf", "tci", "envoy", "forwarded", "req", "socket", "broker"].includes(sourceIpSource) ? sourceIpSource : "unknown",
            brokerInAt: new Date(brokerInMs).toISOString()
        };
        this.pushTimingTrace(trace);
        return trace;
    }
    pushTimingTrace(trace) {
        if (trace.entryType === "event")
            this.timingStore.upsert(trace);
        else
            this.liveTimings.set(trace.id, trace);
    }
    pushTimingEvent(message, errorDetail) {
        this.pushTimingTrace({
            id: this.createTraceId(),
            entryType: "event",
            method: "EVENT",
            url: safeEventLabel(message),
            sourceIp: "system",
            sourceIpSource: "broker",
            brokerInAt: new Date().toISOString(),
            brokerOutAt: new Date().toISOString(),
            totalMs: 0,
            error: errorDetail ? "event_error" : undefined
        });
    }
    recordDamagedSlotRetry(slot, reason, attempt, nextSlotWillBeAdaptive) {
        const nextTarget = nextSlotWillBeAdaptive ? "adaptive" : "existing";
        const message = [
            "damaged-slot retry",
            this.formatSlot(slot),
            `kind=${this.formatKind(slot.kind)}`,
            `attempt=${attempt}`,
            `next=${nextTarget}`
        ].join(" | ");
        (0, logger_1.warn)(`${message} | err=${reason ? "upstream-error" : "unknown"}`);
        this.pushTimingTrace({
            id: this.createTraceId(),
            entryType: "event",
            kind: slot.kind,
            method: "RETRY",
            url: safeEventLabel(message),
            sourceIp: "system",
            sourceIpSource: "broker",
            slot: this.formatSlot(slot),
            slotDynamic: slot.dynamic,
            brokerInAt: new Date().toISOString(),
            brokerOutAt: new Date().toISOString(),
            totalMs: 0,
            error: reason ? "upstream_invalid_object" : undefined
        });
    }
    recycleDamagedSlot(slot, agesUrl) {
        return __awaiter(this, void 0, void 0, function* () {
            try {
                yield this.recycleSlot(slot, agesUrl);
            }
            catch (error) {
                (0, logger_1.warn)(`damaged-slot recycle fail | ${this.formatSlot(slot)} | err=${safeErrorName(error)}`);
                this.pushTimingEvent(`damaged-slot recycle fail: ${this.formatSlot(slot)}`, formatError(error));
            }
        });
    }
    completeTimingTrace(trace) {
        if (!this.liveTimings.delete(trace.id))
            return;
        if (!trace.brokerOutAt) {
            trace.brokerOutAt = new Date().toISOString();
        }
        trace.totalMs = Date.parse(trace.brokerOutAt) - Date.parse(trace.brokerInAt);
        this.timingStore.upsert(trace);
    }
    buildTraceHeaders(trace) {
        var _a, _b, _c, _d, _e, _f;
        return {
            "X-CH09-BRK-Trace-Id": trace.id,
            "X-CH09-BRK-Broker-In": trace.brokerInAt,
            "X-CH09-BRK-Slot-Acquired": (_a = trace.slotAcquiredAt) !== null && _a !== void 0 ? _a : "",
            "X-CH09-BRK-AGES-Start": (_b = trace.agesStartAt) !== null && _b !== void 0 ? _b : "",
            "X-CH09-BRK-AGES-End": (_c = trace.agesEndAt) !== null && _c !== void 0 ? _c : "",
            "X-CH09-BRK-Wait-Ms": String((_d = trace.waitMs) !== null && _d !== void 0 ? _d : 0),
            "X-CH09-BRK-AGES-Ms": String((_e = trace.agesMs) !== null && _e !== void 0 ? _e : 0),
            "X-CH09-BRK-Slot-Dynamic": String((_f = trace.slotDynamic) !== null && _f !== void 0 ? _f : false)
        };
    }
    createTraceId() {
        return (0, node_crypto_1.randomUUID)();
    }
    getKindSummary(kind) {
        const slots = this.slots.filter((slot) => slot.kind === kind);
        const dynamicSlots = slots.filter((slot) => slot.dynamic);
        return {
            kind,
            base: this.getInitialSlots(kind),
            current: slots.length,
            ready: slots.filter((slot) => slot.status === "ready").length,
            inUse: slots.filter((slot) => slot.inUse).length,
            dynamic: dynamicSlots.length,
            dynamicReady: dynamicSlots.filter((slot) => slot.status === "ready").length,
            dynamicInUse: dynamicSlots.filter((slot) => slot.inUse).length,
            max: this.getMaxSlots(kind),
            waiting: this.slotWaiters[kind].length,
            holdMinutes: ADAPTIVE_SLOT_HOLD_MS / 60 / 1000
        };
    }
    isInternalBeatEndpoint(kind, endpoint) {
        return kind === "mini" && endpoint.replace(/^\/+/, "").toLowerCase() === "~mini~/beat.ages";
    }
    buildFunctionEndpoint(kind, functionName) {
        const normalizedFunctionName = functionName.replace(/^\/+/, "");
        const agesFile = normalizedFunctionName.toLowerCase().endsWith(".ages")
            ? normalizedFunctionName
            : `${normalizedFunctionName}.ages`;
        return kind === "mini" ? `/~mini~/${agesFile}` : agesFile;
    }
    appendQueryString(url, queryString) {
        const normalizedQueryString = queryString.replace(/^\?/, "");
        return normalizedQueryString ? `${url}?${normalizedQueryString}` : url;
    }
    resolveEndpoint(endpoint) {
        return `${this.baseUrl.replace(/\/+$/, "")}/${endpoint.replace(/^\/+/, "")}`;
    }
    resolveSlotEndpoint(slot, endpoint) {
        var _a;
        const backend = this.backendConfiguration.backends.find((item) => item.id === slot.backendId);
        return resolveBackendEndpoint((_a = backend === null || backend === void 0 ? void 0 : backend.baseUrl) !== null && _a !== void 0 ? _a : this.baseUrl, endpoint);
    }
    isBackendActive(slot) {
        var _a;
        return !this.isDualHostRestartRunning() && ((_a = this.backendStates.get(slot.backendId)) === null || _a === void 0 ? void 0 : _a.state) === "active";
    }
    isBackendRoutable(slot) {
        var _a;
        const state = (_a = this.backendStates.get(slot.backendId)) === null || _a === void 0 ? void 0 : _a.state;
        // Only global warmup admits ready sessions incrementally; directed recycle stays isolated.
        return state === "active" || state === "degraded" ||
            (state === "warming" && Boolean(this.warmupPromise) && slot.status === "ready");
    }
    isBackendAvailableForMaintenance(slot) {
        var _a;
        const state = (_a = this.backendStates.get(slot.backendId)) === null || _a === void 0 ? void 0 : _a.state;
        return !this.isDualHostRestartRunning() && (state === "active" || state === "degraded");
    }
    restoreBackendHealthIfRecovered(id) {
        const backend = this.backendStates.get(id);
        if ((backend === null || backend === void 0 ? void 0 : backend.state) !== "degraded")
            return;
        const failed = this.slots.find((slot) => slot.backendId === id && slot.status !== "ready");
        if (failed) {
            backend.lastError = failed.lastError;
            return;
        }
        backend.state = "active";
        backend.lastError = undefined;
    }
    formatSlotId(slotId) {
        return slotId.toString().padStart(2, "0");
    }
    formatKind(kind) {
        return kind === "mini" ? "M" : "B";
    }
    formatSlot(slot) {
        return `S${this.formatSlotId(slot.id)}${this.formatKind(slot.kind)}`;
    }
    formatUrl(url) {
        try {
            const parsedUrl = new URL(url);
            return parsedUrl.pathname;
        }
        catch (_a) {
            return url.split("?", 1)[0].replace(this.baseUrl.replace(/\/+$/, ""), "");
        }
    }
    recordSlotUse(slot, agesUrl, body) {
        slot.lastEndpoint = this.formatUrl(agesUrl);
        slot.lastUsedAt = new Date().toISOString();
        slot.lastResponseBody = body.toString("utf8");
        slot.lastResponsePreview = this.previewBody(body);
    }
    clearSlotForWarmup(slot) {
        slot.agesToken = "";
        slot.aspNetSessionId = "";
        slot.warmupResponse = "";
        slot.lastResponsePreview = undefined;
        slot.lastResponseBody = undefined;
        slot.lastEndpoint = undefined;
        slot.lastUsedAt = undefined;
        slot.lastStatusCode = undefined;
        slot.lastInitializedAt = undefined;
        slot.lastError = undefined;
        slot.inUse = false;
    }
    prepareSlotsForWarmup(slots) {
        slots.forEach((slot) => {
            this.clearSlotForWarmup(slot);
            slot.status = "warming";
        });
    }
    previewBody(body) {
        return body.toString("utf8").replace(/\s+/g, " ").trim().slice(0, 100);
    }
    formatHeaderNames(headers) {
        const names = Object.keys(headers !== null && headers !== void 0 ? headers : {}).sort();
        return names.length > 0 ? names.join(",") : "none";
    }
    getRecycleReason(status, body) {
        const avfpInvalidObjectReason = this.getAvfpInvalidObjectReason(body);
        if (avfpInvalidObjectReason) {
            return avfpInvalidObjectReason;
        }
        if (status >= 500) {
            return `proxy returned status ${status}`;
        }
        const responseText = body.toString("utf8");
        if (/Desde el SCRIPT:\s*(SERVICIOS_AVFP_MINI|SAVFP)\s+no es un objeto/i.test(responseText)) {
            return "AGES script object error";
        }
        return "";
    }
    getAvfpInvalidObjectReason(body) {
        return /OSAVFP\s+no es un objeto/i.test(body.toString("utf8")) ? "AGES OSAVFP object error" : "";
    }
    isDllInitError(status, body) {
        if (status !== 503) {
            return false;
        }
        try {
            const payload = JSON.parse(body.toString("utf8"));
            return payload.error === "dll_init_error";
        }
        catch (_a) {
            return /"error"\s*:\s*"dll_init_error"/i.test(body.toString("utf8"));
        }
    }
    runDirectedRecycle(id, backend) {
        return __awaiter(this, void 0, void 0, function* () {
            var _a;
            const slots = this.slots.filter((slot) => slot.backendId === id);
            backend.state = "draining";
            try {
                yield this.waitForDrain(slots, `backend ${id}`);
                backend.state = "recycling";
                this.failedSlotRecycles.delete(id);
                yield this.recycleExecutor(id);
                backend.state = "warming";
                this.prepareSlotsForWarmup(slots);
                const deadline = Date.now() + this.drainTimeoutMs;
                while (slots.some((slot) => slot.status !== "ready") && Date.now() < deadline) {
                    for (const slot of slots.filter((item) => item.status !== "ready"))
                        yield this.initializeSlot(slot);
                    if (slots.some((slot) => slot.status !== "ready"))
                        yield delay(this.pollMs);
                }
                const failed = slots.find((slot) => slot.status !== "ready");
                if (failed)
                    throw new Error((_a = failed.lastError) !== null && _a !== void 0 ? _a : `backend ${id} warmup timeout`);
                backend.state = "active";
                backend.lastError = undefined;
                this.notifySlotWaiters("mini");
                this.notifySlotWaiters("bigb");
                return this.getSummary();
            }
            catch (error) {
                backend.state = "degraded";
                backend.lastError = formatError(error);
                throw error;
            }
        });
    }
    waitForDrain(slots, label) {
        return __awaiter(this, void 0, void 0, function* () {
            const deadline = Date.now() + this.drainTimeoutMs;
            while (slots.some((slot) => slot.inUse || slot.maintenanceInFlight > 0)) {
                if (Date.now() >= deadline)
                    throw new Error(`${label} drain timeout`);
                yield delay(this.pollMs);
            }
        });
    }
    recycleBackendAppPool(id) {
        return __awaiter(this, void 0, void 0, function* () {
            if (!AGES_SSH_HOST || !AGES_SSH_USER)
                throw new Error("AGES SSH target is not configured");
            validateSshPrivateKey(AGES_SSH_KEY_PATH);
            const pool = resolveIisAppPoolName(id, process.env);
            const command = `powershell -NoProfile -NonInteractive -Command "Import-Module WebAdministration; Restart-WebAppPool -Name '${pool}'"`;
            yield execFileAsync("ssh", ["-i", AGES_SSH_KEY_PATH, "-o", "BatchMode=yes", "-o", "ConnectTimeout=10",
                "-o", "StrictHostKeyChecking=accept-new", `${AGES_SSH_USER}@${AGES_SSH_HOST}`, command], { timeout: AGES_SSH_COMMAND_TIMEOUT_MS });
        });
    }
    restartAgesHost(reason) {
        return __awaiter(this, void 0, void 0, function* () {
            const now = Date.now();
            if (this.agesHostRestartRunning) {
                (0, logger_1.warn)(`ages restart skip | reason=${reason} | err=restart already running`);
                return false;
            }
            if (now < this.agesHostRestartCooldownUntil) {
                const remainingSeconds = Math.ceil((this.agesHostRestartCooldownUntil - now) / 1000);
                (0, logger_1.warn)(`ages restart skip | reason=${reason} | err=cooldown | left=${remainingSeconds}s`);
                this.pushTimingEvent(`IIS restart cooldown: ${reason}`, `${remainingSeconds}s`);
                return false;
            }
            if (!AGES_SSH_HOST || !AGES_SSH_USER) {
                (0, logger_1.warn)(`ages restart skip | reason=${reason} | err=missing AGES_SSH_HOST or AGES_SSH_USER`);
                return false;
            }
            try {
                validateSshPrivateKey(AGES_SSH_KEY_PATH);
            }
            catch (error) {
                (0, logger_1.warn)(`ages restart skip | reason=${reason} | err=${safeErrorName(error)}`);
                return false;
            }
            this.agesHostRestartRunning = true;
            this.agesHostRestartCooldownUntil = now + AGES_IIS_RESTART_COOLDOWN_MS;
            this.lastAgesHostRestartStartedAt = new Date(now).toISOString();
            (0, logger_1.warn)(`ages restart start | host=${AGES_SSH_HOST} | user=${AGES_SSH_USER} | reason=${reason}`);
            this.pushTimingEvent(`IIS restart start: ${reason}`);
            void this.notifyAgesRestart(reason);
            try {
                yield execFileAsync("ssh", [
                    "-i",
                    AGES_SSH_KEY_PATH,
                    "-o",
                    "BatchMode=yes",
                    "-o",
                    "StrictHostKeyChecking=accept-new",
                    `${AGES_SSH_USER}@${AGES_SSH_HOST}`,
                    AGES_SSH_RESTART_COMMAND
                ], this.isDualHostRestartRunning() ? { timeout: AGES_SSH_COMMAND_TIMEOUT_MS } : {});
                (0, logger_1.log)(`ages restart ok | host=${AGES_SSH_HOST} | reason=${reason}`);
                this.pushTimingEvent(`IIS restart ok: ${reason}`);
                void this.startWarmUp(`host restart ${reason}`);
                return true;
            }
            catch (error) {
                (0, logger_1.warn)(`ages restart fail | host=${AGES_SSH_HOST} | reason=${reason} | err=${safeErrorName(error)}`);
                this.pushTimingEvent(`IIS restart fail: ${reason}`, formatError(error));
                return false;
            }
            finally {
                this.lastAgesHostRestartFinishedAt = new Date().toISOString();
                this.agesHostRestartRunning = false;
            }
        });
    }
    notifyAgesRestart(reason) {
        return __awaiter(this, void 0, void 0, function* () {
            yield (0, logger_1.sendDebugMail)("CH09-BRK IIS restart", [
                `CH09-BRK detecto ${reason} y lanzo reinicio de IIS.`,
                `Host: ${AGES_SSH_HOST}`,
                `AGES: ${this.baseUrl}`,
                `Fecha: ${new Date().toISOString()}`
            ].join("\n"));
        });
    }
    resetPoolForWarmup(reason) {
        return __awaiter(this, void 0, void 0, function* () {
            (0, logger_1.warn)(`warmup reset | reason=${reason}`);
            this.initialWarmupFinished = false;
            this.prepareSlotsForWarmup(this.slots);
        });
    }
}
exports.AgesConnectionPool = AgesConnectionPool;
function getHostFromUrl(url) {
    try {
        return new URL(url).hostname;
    }
    catch (_a) {
        return "";
    }
}
function getProtocolFromUrl(url) {
    try {
        return new URL(url).protocol.replace(/:$/, "");
    }
    catch (_a) {
        return "";
    }
}
function formatError(error) {
    if (error instanceof Error) {
        const details = [
            error.name,
            error.message,
            getErrorCause(error),
            error.stack ? `stack=${error.stack.split("\n").slice(0, 3).join(" <- ")}` : ""
        ].filter(Boolean);
        return details.join(" | ");
    }
    return String(error);
}
function getErrorCause(error) {
    const withCause = error;
    if (!withCause.cause) {
        return "";
    }
    if (withCause.cause instanceof Error) {
        const causeWithCode = withCause.cause;
        return `cause=${causeWithCode.name}:${causeWithCode.message}${causeWithCode.code ? ` code=${causeWithCode.code}` : ""}`;
    }
    return `cause=${String(withCause.cause)}`;
}
function getBodySize(body) {
    if (!body) {
        return 0;
    }
    if (typeof body === "string") {
        return Buffer.byteLength(body);
    }
    if (Buffer.isBuffer(body)) {
        return body.length;
    }
    if (body instanceof URLSearchParams) {
        return Buffer.byteLength(body.toString());
    }
    return 0;
}
function safeEventLabel(message) {
    if (message.startsWith("damaged-slot retry"))
        return "damaged-slot retry";
    if (message.startsWith("damaged-slot recycle fail"))
        return "damaged-slot recycle fail";
    const restart = /^IIS restart (cooldown|start|ok|fail):/.exec(message);
    return restart ? `IIS restart ${restart[1]}` : "system event";
}
function createInitialEndpoints() {
    return [
        ...Array(getEnvSlotCount("slots_mini", DEFAULT_MINI_SLOTS)).fill({
            kind: "mini",
            endpoint: "/~mini~/dummy_val.ages"
        }),
        ...Array(getEnvSlotCount("slots_bigb", DEFAULT_BIGB_SLOTS)).fill({
            kind: "bigb",
            endpoint: "dummy_val.ages"
        })
    ];
}
function getEnvSlotCount(envName, fallback) {
    const rawValue = process.env[envName];
    if (!rawValue) {
        return fallback;
    }
    const value = Number.parseInt(rawValue, 10);
    if (!Number.isInteger(value) || value < 0) {
        (0, logger_1.warn)(`Invalid ${envName}="${rawValue}". Using fallback ${fallback}.`);
        return fallback;
    }
    return value;
}
function readEnvFileValue(name) {
    try {
        const envText = (0, fs_1.readFileSync)("/app/.env", "utf8");
        const match = envText.match(new RegExp(`^${name}=(.*)$`, "m"));
        return match ? match[1].trim() : "";
    }
    catch (_a) {
        return "";
    }
}
function hasHeader(headers, headerName) {
    return Object.keys(headers).some((key) => key.toLowerCase() === headerName.toLowerCase());
}
function getEnvMaxSlotCount(envName, minimum) {
    const value = getEnvSlotCount(envName, minimum);
    if (value < minimum) {
        (0, logger_1.warn)(`Invalid ${envName}="${process.env[envName]}". Using minimum ${minimum}.`);
        return minimum;
    }
    return value;
}
function getEnvDurationMinutes(envName, fallback) {
    const rawValue = process.env[envName];
    if (!rawValue) {
        return fallback;
    }
    const value = Number.parseInt(rawValue, 10);
    if (!Number.isInteger(value) || value < 1) {
        (0, logger_1.warn)(`Invalid ${envName}="${rawValue}". Using fallback ${fallback}.`);
        return fallback;
    }
    return value;
}
function getEnvDurationSeconds(envName, fallback) {
    const rawValue = process.env[envName];
    if (!rawValue) {
        return fallback;
    }
    const value = Number.parseInt(rawValue, 10);
    if (!Number.isInteger(value) || value < 1) {
        (0, logger_1.warn)(`Invalid ${envName}="${rawValue}". Using fallback ${fallback}.`);
        return fallback;
    }
    return value;
}
function isConfigEnabled(name, fallback = false) {
    const rawValue = process.env[name];
    if (rawValue === undefined) {
        return fallback;
    }
    return ["1", "true", "yes", "on", "enabled"].includes(rawValue.trim().toLowerCase());
}
function safeErrorName(error) {
    if (!(error instanceof Error))
        return "Error";
    return ["AbortError", "TimeoutError", "TypeError", "Error"].includes(error.name) ? error.name : "Error";
}
function validateSshPrivateKey(path) {
    let keyStat;
    try {
        keyStat = (0, fs_1.statSync)(path);
    }
    catch (_a) {
        throw new Error(`AGES SSH private key is unavailable at ${path}`);
    }
    if (!keyStat.isFile() || keyStat.size === 0) {
        throw new Error(`AGES SSH private key is not a non-empty regular file at ${path}`);
    }
    if (process.platform !== "win32" && (keyStat.mode & 0o077) !== 0) {
        throw new Error(`AGES SSH private key permissions are too open at ${path}`);
    }
}
function resolveBackendConfiguration(env, legacyBaseUrl = AGES_BASE_URL) {
    var _a, _b, _c, _d;
    const backendA = (_b = (_a = env.HAAGES_A) === null || _a === void 0 ? void 0 : _a.trim()) !== null && _b !== void 0 ? _b : "";
    const backendB = (_d = (_c = env.HAAGES_B) === null || _c === void 0 ? void 0 : _c.trim()) !== null && _d !== void 0 ? _d : "";
    if (Boolean(backendA) !== Boolean(backendB)) {
        throw new Error("HAAGES_A and HAAGES_B must be configured together");
    }
    if (!backendA) {
        return { mode: "legacy", backends: [{ id: "legacy", baseUrl: legacyBaseUrl }] };
    }
    for (const value of [backendA, backendB]) {
        const parsed = new URL(value);
        if (!["http:", "https:"].includes(parsed.protocol))
            throw new Error(`Invalid AGES backend URL: ${value}`);
    }
    return { mode: "dual", backends: [{ id: "A", baseUrl: backendA }, { id: "B", baseUrl: backendB }] };
}
function chooseLeastLoadedBackend(backends, assigned) {
    if (backends.length === 0)
        throw new Error("No active AGES backend is available for adaptive growth");
    return backends.reduce((best, candidate) => assigned.filter((id) => id === candidate.id).length < assigned.filter((id) => id === best.id).length
        ? candidate
        : best);
}
function resolveIisAppPoolName(id, env) {
    var _a, _b;
    const value = (_b = (_a = (id === "A" ? env.AGES_IIS_APP_POOL_A : env.AGES_IIS_APP_POOL_B)) === null || _a === void 0 ? void 0 : _a.trim()) !== null && _b !== void 0 ? _b : "";
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(value))
        throw new Error(`Invalid IIS AppPool name for backend ${id}`);
    return value;
}
function resolveBackendEndpoint(baseUrl, endpoint) {
    return `${baseUrl.replace(/\/+$/, "")}/${endpoint.replace(/^\/+/, "")}`;
}
function delay(milliseconds) {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
exports.agesConnectionPool = new AgesConnectionPool();
