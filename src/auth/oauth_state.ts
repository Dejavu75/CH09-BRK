import Database from "better-sqlite3";
import {createCipheriv, createDecipheriv, createHash, randomBytes} from "node:crypto";
import {closeSync, constants, existsSync, fsyncSync, lstatSync, openSync, readFileSync, writeFileSync} from "node:fs";
import {dirname, join} from "node:path";
import type {AgesOAuthConfig, Grant, RegisteredClient} from "./ages_oauth";
import type {Session} from "./ages_web";

type Snapshot = {
  version: 1;
  binding: string;
  sessions: [string,Session][];
  clients: [string,RegisteredClient][];
  grants: Grant[];
  consumed: [string,string][];
};

function privateFile(file: string, directory = false) {
  const stat = lstatSync(file);
  if (!(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1) ||
      (process.platform !== "win32" && (stat.uid !== process.getuid?.() && !(directory && process.getuid?.() === 0)
        || (stat.mode & (directory ? 0o077 : 0o177)) !== 0))) {
    throw new Error("OAuth state requires private local storage");
  }
}

function createPrivate(file: string, bytes: Buffer) {
  const fd = openSync(file, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(fd,bytes);
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

export type OAuthState = ReturnType<typeof openOAuthState>;

export function openOAuthState(authFile: string, config: AgesOAuthConfig, now = Date.now) {
  const dir = dirname(authFile);
  privateFile(dir,true);
  const file = join(dir,"ages-oauth.sqlite");
  const keyFile = join(dir,"ages-oauth.key");
  if (!existsSync(file)) {
    if (!existsSync(keyFile)) createPrivate(keyFile,randomBytes(32));
    createPrivate(file,Buffer.alloc(0));
  }
  privateFile(file);
  privateFile(keyFile);
  const key = readFileSync(keyFile);
  if (key.length !== 32) throw new Error("Invalid OAuth state key");
  const binding = createHash("sha256").update(JSON.stringify(config,Object.keys(config).sort())).digest("hex");
  const db = new Database(file,{fileMustExist:true});
  const sessions = new Map<string,Session>();
  const clients = new Map<string,RegisteredClient>();
  const access = new Map<string,Grant>(), refresh = new Map<string,Grant>();
  const consumedRefresh = new Map<string,Grant>();
  const rotating = new Set<string>();

  // One exclusive writer. A single SQLite statement commits all linked families together.
  function save() {
    const time = now();
    const grants = [...refresh.values()].filter(g => !g.revoked && g.expires > time &&
      !rotating.has(g.session) && (sessions.get(g.session)?.deadline ?? 0) > time);
    const linked = new Set(grants.map(g=>g.session));
    const active = new Set(grants);
    const snapshot: Snapshot = {
      version:1,binding,grants,
      sessions:[...sessions].filter(([id])=>linked.has(id))
        .map(([id,{rotating: _pending,...session}])=>[id,session]),
      clients:[...clients].filter(([,c])=>!!c.authorized && c.expires > time),
      consumed:[...consumedRefresh].filter(([,g])=>active.has(g)).map(([hash,g])=>[hash,g.refreshHash])
    };
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm",key,nonce);
    const body = Buffer.concat([cipher.update(JSON.stringify(snapshot),"utf8"),cipher.final()]);
    db.prepare("INSERT OR REPLACE INTO oauth_state(id,payload) VALUES(1,?)")
      .run(Buffer.concat([nonce,cipher.getAuthTag(),body]));
  }

  try {
    db.pragma("locking_mode = EXCLUSIVE");
    db.pragma("synchronous = FULL");
    db.exec("CREATE TABLE IF NOT EXISTS oauth_state(id INTEGER PRIMARY KEY CHECK(id=1), payload BLOB NOT NULL)");
    const row = db.prepare("SELECT payload FROM oauth_state WHERE id=1").get() as {payload:Buffer}|undefined;
    if (row) {
      const bytes = row.payload;
      const cipher = createDecipheriv("aes-256-gcm",key,bytes.subarray(0,12));
      cipher.setAuthTag(bytes.subarray(12,28));
      const data: Snapshot = JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)),cipher.final()]).toString());
      if (data.version !== 1) throw new Error("Unsupported OAuth state version");
      if (data.binding === binding) {
        const time = now();
        for (const [id,s] of data.sessions) if (s.deadline > time && s.origin === config.issuer) sessions.set(id,s);
        for (const [id,c] of data.clients) if (c.expires > time) clients.set(id,c);
        for (const grant of data.grants) {
          if (!sessions.has(grant.session) || grant.expires <= time) continue;
          refresh.set(grant.refreshHash,grant);
          if (grant.accessExpires > time) access.set(grant.accessHash,grant);
        }
        // Replay must revoke the same object as both live token indexes.
        for (const [hash,current] of data.consumed) {
          const grant = refresh.get(current);
          if (grant) consumedRefresh.set(hash,grant);
        }
      }
    }
    save();
  } catch (error) { db.close(); throw error; }
  return {sessions,clients,access,refresh,consumedRefresh,rotating,save,close:()=>db.close()};
}
