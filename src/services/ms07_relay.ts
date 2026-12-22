import { BROKER_BUILD_INFO } from "../generated/build_info";

type RelayConfig = { url: string; key: string; mscode: string; instance: string; interval: number; timeout: number };
type BuildEntry = { version?: string; compiledAt?: string };
type AgesBuild = Partial<Record<"mini" | "bigBoy" | "globals" | "ges", BuildEntry>>;
type AgesBeat = { status: "OK" | "down"; miniVersion?: string; bigBoyVersion?: string; security?: 0 | 1 | 2; build?: AgesBuild };

export function readMs07RelayConfig(env: NodeJS.ProcessEnv): RelayConfig | undefined {
  if (env.BROKER_MS07_RELAY_ENABLED !== "true") return;
  const url = new URL(env.BROKER_MS07_RELAY_URL ?? "");
  const key = env.BROKER_MS07_RELAY_KEY ?? "";
  const mscode = env.MSCODE?.trim() ?? "";
  const instance = env.MSINSTANCE?.trim() ?? "";
  const interval = Number(env.MSMONINTERVAL ?? "600") * 1000;
  const timeout = Number(env.BROKER_MS07_RELAY_TIMEOUT_MS ?? "5000");
  const identity = /^[\w.-]{1,30}$/;
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
      !/^[A-Za-z0-9_-]{43,128}$/.test(key) || !identity.test(mscode) || !identity.test(instance) ||
      !Number.isInteger(interval) || interval < 10000 || interval > 86400000 ||
      !Number.isInteger(timeout) || timeout < 100 || timeout * 2 >= interval) {
    throw new Error("Invalid MS07 heartbeat relay configuration");
  }
  return { url: url.href, key, mscode, instance, interval, timeout };
}

function version(value: unknown): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return;
  const v = String(value).trim();
  if (/^[\w.+-]{1,80}$/.test(v)) return v;
}

function member(value: unknown, name: string): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return;
  return Object.entries(value).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
}

function timestamp(value: unknown): string | undefined {
  if (typeof value !== "string" || /[\x00-\x1f\x7f]/.test(value)) return;
  const text = value.trim();
  if (!text || text.length > 80) return;
  const compact = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(text);
  const date = compact ? `${compact[1]}-${compact[2]}-${compact[3]}T${compact[4]}:${compact[5]}:${compact[6]}Z` : text;
  const parts = /^(\d{4}-\d{2}-\d{2})(?:$|[Tt ](\d{2}):)/.exec(date);
  if (!parts || Number(parts[2]) >= 24 || !Number.isFinite(Date.parse(date))) return;
  const midnight = new Date(parts[1] + "T00:00:00Z");
  if (Number.isFinite(midnight.getTime()) && midnight.toISOString().slice(0, 10) === parts[1]) return text;
}

function agesBuild(value: unknown): AgesBuild | undefined {
  const build: AgesBuild = {};
  for (const name of ["mini", "bigBoy", "globals", "ges"] as const) {
    const source = member(value, name);
    const entryVersion = version(member(source, "version"));
    const compiledAt = timestamp(name === "globals" && typeof source === "string" ? source : member(source, "compiledAt"));
    if (entryVersion || compiledAt) {
      build[name] = { ...(entryVersion ? { version: entryVersion } : {}), ...(compiledAt ? { compiledAt } : {}) };
    }
  }
  if (Object.keys(build).length) return build;
}

async function probeAges(base: string, key: string | undefined, timeout: number): Promise<AgesBeat> {
  const url = new URL(base);
  if (url.username || url.password || url.search || url.hash || !["http:", "https:"].includes(url.protocol)) {
    throw new Error("Invalid AGES probe origin");
  }
  url.pathname = url.pathname.replace(/\/+$/, "") + "/~mini~/beat.ages";
  const response = await fetch(url, {
    headers: { Accept: "application/json", ...(key ? { "X-AGES-API-Key": key } : {}) },
    redirect: "error", signal: AbortSignal.timeout(timeout)
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    return { status: "down" };
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > 65536) {
      await reader.cancel();
      return { status: "down" };
    }
    chunks.push(Buffer.from(value));
  }
  const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const upstreamBuild = member(payload, "build");
  const miniVersion = version(member(member(upstreamBuild, "mini"), "version") ?? payload?.Version_AGES_MINI);
  const bigBoyVersion = version(member(member(upstreamBuild, "bigBoy"), "version") ?? payload?.Version_AGES);
  if (!miniVersion && !bigBoyVersion) return { status: "down" };
  const build = agesBuild(upstreamBuild);
  const security = member(payload, "security");
  return {
    status: "OK", miniVersion, bigBoyVersion, ...(build ? { build } : {}),
    ...(security === 0 || security === 1 || security === 2 ? { security } : {})
  };
}

export async function relayMs07Beat(config: RelayConfig, origins: string[], agesKey?: string, send = fetch): Promise<void> {
  const results = await Promise.all(origins.map(base => probeAges(base, agesKey, config.timeout)
    .catch((): AgesBeat => ({ status: "down" }))));
  const ages = results.find(result => result.status === "OK") ?? { status: "down" };
  const response = await send(config.url, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(config.timeout),
    headers: { Authorization: "Bearer " + config.key, "Content-Type": "application/json" },
    body: JSON.stringify({
      broker: {
        mscode: config.mscode, instance: config.instance, status: "OK",
        build: { version: BROKER_BUILD_INFO.version, builtAt: timestamp(BROKER_BUILD_INFO.builtAt) }
      },
      ages
    })
  });
  await response.body?.cancel();
  if (response.status !== 204) throw new Error("MS07 rejected the heartbeat relay");
}

export function startMs07Relay(config: RelayConfig, origins: string[], agesKey: string | undefined, warn: (message: string) => void): () => void {
  const controller = new AbortController();
  let timer: NodeJS.Timeout;
  const run = async () => {
    const started = Date.now();
    try {
      await relayMs07Beat(config, origins, agesKey);
    } catch {
      warn("MS07 heartbeat relay delivery failed");
    } finally {
      if (!controller.signal.aborted) timer = setTimeout(run, Math.max(0, config.interval - (Date.now() - started))).unref();
    }
  };
  void run();
  return () => { controller.abort(); clearTimeout(timer); };
}
