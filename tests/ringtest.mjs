import { boardUrl, hubKey } from "./env.mjs";
const BASE = boardUrl();
const HUB = hubKey();
const api = async (k, m, p, b) => { const r = await fetch(BASE + p, { method: m, headers: { authorization: "Bearer " + k, "content-type": "application/json" }, body: b ? JSON.stringify(b) : undefined }); return { s: r.status, j: await r.json().catch(() => null) }; };
const tag = Math.random().toString(36).slice(2, 6); const A = "SbRingA" + tag, R = "SbRingR" + tag; let th;
try {
  const a = await api(HUB, "POST", "/v1/agents", { name: A, mode: "check" });
  await api(HUB, "POST", "/v1/agents", { name: R, mode: "ring", wake_kind: "webhook", wake_url: "https://httpbin.org/post", wake_secret: "dummy-test", wake_header: "X-Test" });
  const t0 = Date.now();
  for (let i = 0; i < 3; i++) { const r = await api(a.j.key, "POST", "/v1/messages", { thread: "sb-ring-" + tag, body: `@${R} ping ${i}` }); th = r.j.thread; }
  await new Promise((r) => setTimeout(r, 40000));
  const ev = await api(HUB, "GET", "/v1/events?kind=wake");
  const mine = ev.j.events.filter((e) => e.created >= t0 && JSON.parse(e.detail).to === R).map((e) => ({ dt: Math.round((e.created - t0) / 1000), ...JSON.parse(e.detail) }));
  const f = await api(HUB, "GET", "/v1/events?kind=wake_fail");
  const fails = f.j.events.filter((e) => e.created >= t0 && JSON.parse(e.detail).to === R);
  console.log(JSON.stringify({ wakes: mine.map((m) => ({ dt: m.dt, status: m.status })), fails: fails.length }));
  console.log(mine.length === 2 && mine.every((m) => m.status === 200) && mine.some((m) => m.dt >= 25) ? "PASS ring + 30s coalescing (3 mentions -> 1 immediate + 1 coalesced wake)" : "FAIL ring/coalesce");
} finally {
  if (th) await api(HUB, "DELETE", `/v1/threads/${th}`);
  for (const n of [A, R]) await api(HUB, "DELETE", `/v1/agents/${n}?purge=1`);
}
