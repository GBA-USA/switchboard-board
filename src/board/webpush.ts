// Web Push protocol, generic and dependency-free: VAPID (RFC 8292) with ES256, and payload encryption
// per RFC 8291 / RFC 8188 ("aes128gcm") on WebCrypto. Knows nothing about the board, D1, or any user.
// The private VAPID key is given to sendWebPush by the caller (from env or the secrets table); it is
// never logged, never returned, and never written anywhere by this module.

export type VapidKeys = {
  publicKey: string;   // base64url, 65-byte uncompressed P-256 point (what the browser gets as applicationServerKey)
  privateKey: string;  // base64url, 32-byte P-256 scalar (the same format `web-push generate-vapid-keys` prints)
  subject: string;     // "mailto:..." or an https: URL
};
export type PushTarget = { endpoint: string; p256dh: string; auth: string };
export type PushResult = { ok: boolean; status: number; error?: string };

const te = new TextEncoder();
export function b64urlToBytes(s: string): Uint8Array {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u;
}
export function bytesToB64url(u: Uint8Array | ArrayBuffer): string {
  const a = u instanceof Uint8Array ? u : new Uint8Array(u);
  let s = ""; for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
const concat = (...parts: Uint8Array[]) => { const n = parts.reduce((s, p) => s + p.length, 0); const out = new Uint8Array(n); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; };
const buf = (u: Uint8Array): ArrayBuffer => u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer;

/** Shape checks the subscription API uses before storing anything. */
export function validP256dh(s: unknown): s is string { try { return typeof s === "string" && /^[A-Za-z0-9_-]{80,90}$/.test(s) && (() => { const b = b64urlToBytes(s); return b.length === 65 && b[0] === 4; })(); } catch { return false; } }
export function validAuth(s: unknown): s is string { try { return typeof s === "string" && /^[A-Za-z0-9_-]{20,26}$/.test(s) && b64urlToBytes(s).length === 16; } catch { return false; } }
export function validVapidPublic(s: unknown): s is string { return validP256dh(s); }
export function validVapidPrivate(s: unknown): s is string { try { return typeof s === "string" && /^[A-Za-z0-9_-]{40,46}$/.test(s) && b64urlToBytes(s).length === 32; } catch { return false; } }
/** Push service endpoints are https. Loopback http is allowed so local tests can run a fake push service. */
export function validEndpoint(s: unknown): s is string {
  if (typeof s !== "string" || s.length > 2048) return false;
  try { const u = new URL(s); return u.protocol === "https:" || (u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]")); } catch { return false; }
}

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, bits: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", buf(ikm), "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: buf(salt), info: buf(info) }, key, bits));
}

/**
 * RFC 8291 encryption of `plaintext` for one subscription. Output is the full aes128gcm body:
 * salt(16) | rs(4) | idlen(1)=65 | as_public(65) | ciphertext+tag. A fresh ephemeral key per message.
 */
export async function encryptPayload(target: { p256dh: string; auth: string }, plaintext: Uint8Array): Promise<Uint8Array> {
  const uaPublic = b64urlToBytes(target.p256dh);
  const authSecret = b64urlToBytes(target.auth);
  const asKeys = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]) as CryptoKeyPair;
  const asPublic = new Uint8Array((await crypto.subtle.exportKey("raw", asKeys.publicKey)) as ArrayBuffer);
  const uaKey = await crypto.subtle.importKey("raw", buf(uaPublic), { name: "ECDH", namedCurve: "P-256" }, false, []);
  // workers-types spells the ECDH parameter `$public`; the runtime property is `public` (WebCrypto standard).
  const ecdhParams = { name: "ECDH", public: uaKey } as unknown as Parameters<SubtleCrypto["deriveBits"]>[0];
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits(ecdhParams, asKeys.privateKey, 256));
  const ikm = await hkdf(authSecret, ecdh, concat(te.encode("WebPush: info\0"), uaPublic, asPublic), 256);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, te.encode("Content-Encoding: aes128gcm\0"), 128);
  const nonce = await hkdf(salt, ikm, te.encode("Content-Encoding: nonce\0"), 96);
  const record = concat(plaintext, new Uint8Array([2])); // 0x02 = last record delimiter, no extra padding
  const aes = await crypto.subtle.importKey("raw", buf(cek), "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: buf(nonce) }, aes, buf(record)));
  const rs = new Uint8Array(4); new DataView(rs.buffer).setUint32(0, 4096);
  return concat(salt, rs, new Uint8Array([asPublic.length]), asPublic, ct);
}

// ---- VAPID ----
const jwtCache = new Map<string, { token: string; exp: number }>(); // per (audience, public key); tokens live 12 h, reused for 1 h
async function vapidSigningKey(keys: VapidKeys): Promise<CryptoKey> {
  const pub = b64urlToBytes(keys.publicKey);
  if (pub.length !== 65 || pub[0] !== 4) throw new Error("vapid public key must be a 65-byte uncompressed P-256 point");
  const jwk: JsonWebKey = { kty: "EC", crv: "P-256", x: bytesToB64url(pub.slice(1, 33)), y: bytesToB64url(pub.slice(33, 65)), d: keys.privateKey, ext: false };
  return crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
}
/** `Authorization: vapid t=<jwt>, k=<public key>` for this endpoint's origin. */
export async function vapidAuthorization(endpoint: string, keys: VapidKeys, now = Date.now()): Promise<string> {
  const aud = new URL(endpoint).origin;
  const cacheKey = `${aud}|${keys.publicKey}`;
  const hit = jwtCache.get(cacheKey);
  if (hit && hit.exp - now > 60 * 60000) return `vapid t=${hit.token}, k=${keys.publicKey}`;
  const exp = Math.floor(now / 1000) + 12 * 3600;
  const header = bytesToB64url(te.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = bytesToB64url(te.encode(JSON.stringify({ aud, exp, sub: keys.subject })));
  const data = `${header}.${claims}`;
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, await vapidSigningKey(keys), buf(te.encode(data))); // raw r|s, which is the JWS form
  const token = `${data}.${bytesToB64url(sig)}`;
  jwtCache.set(cacheKey, { token, exp: exp * 1000 });
  return `vapid t=${token}, k=${keys.publicKey}`;
}

/** Encrypt + POST one message. Never throws; a network error is {ok:false,status:0}. */
export async function sendWebPush(target: PushTarget, payload: string, keys: VapidKeys, opts: { ttl?: number; urgency?: "very-low" | "low" | "normal" | "high"; topic?: string } = {}): Promise<PushResult> {
  let body: Uint8Array, authorization: string;
  try { body = await encryptPayload(target, te.encode(payload)); authorization = await vapidAuthorization(target.endpoint, keys); }
  catch (e: any) { return { ok: false, status: 0, error: `encrypt: ${String(e?.message || e)}` }; }
  const headers: Record<string, string> = { "content-type": "application/octet-stream", "content-encoding": "aes128gcm", ttl: String(opts.ttl ?? 86400), urgency: opts.urgency || "normal", authorization };
  if (opts.topic) headers.topic = opts.topic;
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 10000);
  try {
    const r = await fetch(target.endpoint, { method: "POST", headers, body: buf(body), signal: ctl.signal });
    return { ok: r.ok, status: r.status };
  } catch (e: any) { return { ok: false, status: 0, error: String(e?.message || e) }; } finally { clearTimeout(t); }
}
