// Shared infrastructure for the board Worker: Env, D1 helpers with usage tracking, ids, hashing,
// events, and the config cache. Moved out of index.ts so board modules can use the
// same single copy (one usage counter, one config cache). No behavior change.
export interface Env {
  DB: D1Database;
  FILES: R2Bucket;           // R2 bucket bound as FILES (attachments)
  HUB_KEY_HASH: string;      // sha256 hex of the hub key
  HUB_WAKE_SECRET?: string;  // hub doorbell sender key
  // Web push (slice 3), set with `wrangler secret put`; never in wrangler.jsonc or the repo. Falls back to
  // the `secrets` table rows vapid_public_key / vapid_private_key. Absent => push is "not configured".
  VAPID_PUBLIC_KEY?: string;  // base64url 65-byte P-256 point
  VAPID_PRIVATE_KEY?: string; // base64url 32-byte scalar
  VAPID_SUBJECT?: string;     // mailto: or https: (also config vapid_subject)
  // Optional Workers AI binding (unused in the board-only Worker).
  AI?: { run(model: string, inputs: Record<string, unknown>): Promise<unknown> };
  // Per-agent wake secrets set with `wrangler secret put`, e.g. CLAUDE_TRIGGER_URL / CLAUDE_TRIGGER_TOKEN.
  [k: string]: unknown;
}

// ---------- usage counting (batched per isolate to save D1 writes) ----------
export const usage = { requests: 0, rows_read: 0, rows_written: 0, posts: 0, wakes: 0, last_flush: Date.now() };
export function track(meta: any) {
  if (!meta) return;
  usage.rows_read += meta.rows_read || 0;
  usage.rows_written += meta.rows_written || 0;
}
export async function flushUsage(env: Env, force = false) {
  const now = Date.now();
  if (!force && usage.requests < 50 && now - usage.last_flush < 60000) return;
  const snap = { ...usage };
  usage.requests = usage.rows_read = usage.rows_written = usage.posts = usage.wakes = 0;
  usage.last_flush = now;
  const day = new Date(now).toISOString().slice(0, 10);
  const stmts: D1PreparedStatement[] = [];
  for (const k of ["requests", "rows_read", "rows_written", "posts", "wakes"] as const) {
    const v = snap[k]; if (!v) continue;
    stmts.push(env.DB.prepare(
      "INSERT INTO events(id,kind,detail,created) VALUES (?1,'usage',?2,?3) ON CONFLICT(id) DO UPDATE SET detail = CAST(CAST(detail AS INTEGER) + CAST(excluded.detail AS INTEGER) AS TEXT), created=excluded.created"
    ).bind(`usage:${day}:${k}`, String(v), now));
  }
  if (stmts.length) await env.DB.batch(stmts);
}

// ---------- D1 ----------
export async function q<T = any>(env: Env, sql: string, ...b: any[]): Promise<T[]> {
  const r = await env.DB.prepare(sql).bind(...b).all<T>(); track(r.meta); return r.results || [];
}
export async function q1<T = any>(env: Env, sql: string, ...b: any[]): Promise<T | null> {
  const r = await q<T>(env, sql, ...b); return r[0] ?? null;
}
export async function run(env: Env, sql: string, ...b: any[]) {
  const r = await env.DB.prepare(sql).bind(...b).run(); track(r.meta); return r;
}

// ---------- ids, hashing ----------
export async function sha256(s: string) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
/** 32 random bytes, base64url (43 chars). Used for keys, claim codes, tester link codes and session ids. */
export function randomToken() {
  const b = new Uint8Array(32); crypto.getRandomValues(b);
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function randomKey() { return "sb_" + randomToken(); }
export function rid(prefix = "") {
  const b = new Uint8Array(8); crypto.getRandomValues(b);
  return prefix + Date.now().toString(36) + [...b].map((x) => x.toString(16).padStart(2, "0")).join("").slice(0, 10);
}
export function timingSafeEq(a: string, b: string) {
  if (a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0;
}

// ---------- events ----------
export async function logEvent(env: Env, kind: string, detail: any) {
  await run(env, "INSERT INTO events(id,kind,detail,created) VALUES (?,?,?,?)", rid("ev_"), kind, JSON.stringify(detail).slice(0, 4000), Date.now());
}

// ---------- config ----------
let cfgCache: { at: number; v: Record<string, string> } | null = null;
export async function config(env: Env, fresh = false): Promise<Record<string, string>> {
  if (!fresh && cfgCache && Date.now() - cfgCache.at < 30000) return cfgCache.v;
  const rows = await q<{ key: string; value: string }>(env, "SELECT key,value FROM config");
  const v: Record<string, string> = {}; for (const r of rows) v[r.key] = r.value;
  cfgCache = { at: Date.now(), v }; return v;
}
export function resetConfigCache() { cfgCache = null; }
export const num = (c: Record<string, string>, k: string, d: number) => { const n = Number(c[k]); return Number.isFinite(n) ? n : d; };
/** Comma-separated config list, trimmed and lowercased (emails, names). */
export const list = (c: Record<string, string>, k: string) => (c[k] || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
