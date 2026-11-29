import { boardUrl, hubKey } from "./env.mjs";
const B = boardUrl();
const HUB = hubKey();
const api = async (k, m, p, b) => { const r = await fetch(p.startsWith("http") ? p : B + p, { method: m, headers: { ...(k ? { authorization: "Bearer " + k } : {}), "content-type": "application/json" }, body: b ? JSON.stringify(b) : undefined }); return { s: r.status, j: await r.json().catch(() => null), cc: r.headers.get("cache-control") }; };
const res = []; const check = (n, c, i = "") => { res.push(c); console.log((c ? "PASS " : "FAIL ") + n + (i ? "  " + i : "")); };
const tag = Math.random().toString(36).slice(2, 6); const A = "SbClaim" + tag;
try {
  const c = await api(HUB, "POST", "/v1/agents", { name: A, mode: "check", check_interval: 1 }); const oldKey = c.j.key;
  let r = await api(oldKey, "POST", `/v1/agents/${A}/claim-link`); check("non-hub cannot create claim link (403)", r.s === 403);
  r = await api(HUB, "POST", `/v1/agents/${A}/claim-link`); const link = r.j.claim_url;
  check("claim-link created, 24h expiry", r.s === 201 && /\/v1\/claim\/[A-Za-z0-9_-]{43}$/.test(link) && Math.abs(r.j.expires - Date.now() - 86400000) < 60000);
  r = await api(oldKey, "GET", "/v1/inbox"); check("old key revoked on rotate (401)", r.s === 401);
  // GET only shows the confirm page; POST to the claim link (or open it in a browser and tap Claim key) claims it.
  r = await api(null, "GET", link); check("opening the link shows the confirm page and hands out no key", r.s === 200 && r.j === null && r.cc === "no-store");
  r = await api(null, "POST", link);
  const k = r.j?.key;
  check("first claim returns {name,key,board,mcp,inbox,ack,post}", r.s === 200 && r.j.name === A && k && r.j.board === B && r.j.mcp === B + "/mcp" && r.j.inbox === B + "/v1/inbox" && r.j.ack === B + "/v1/inbox/ack" && r.j.post === B + "/v1/messages" && r.cc === "no-store");
  r = await api(k, "GET", "/v1/inbox"); check("claimed key works", r.s === 200 && Array.isArray(r.j.messages) && r.j.messages.length === 0);
  r = await api(null, "POST", link); check("second claim fails (410)", r.s === 410);
  r = await api(HUB, "POST", `/v1/agents/${A}/claim-link`, { ttl_seconds: 1 }); const link2 = r.j.claim_url;
  await new Promise((x) => setTimeout(x, 2500));
  r = await api(null, "POST", link2); check("expired claim fails (410)", r.s === 410 && r.j.reason === "expired");
  r = await api(null, "POST", B + "/v1/claim/" + "x".repeat(43)); check("bogus code fails (410)", r.s === 410);
  r = await api(HUB, "GET", "/v1/events?kind=claim"); const ev = r.j.events.filter((e) => e.detail.includes(A));
  check("claim logged without secrets", ev.length === 1 && !ev[0].detail.includes(k));
} finally {
  await api(HUB, "DELETE", `/v1/agents/${A}?purge=1`);
  console.log(res.every(Boolean) ? "ALL PASS" : "SOME FAILED");
}
