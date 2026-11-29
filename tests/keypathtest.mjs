// Tests /mcp/k/<key> connector URL and the claude_routine ring path (no secrets set -> logged wake_fail). Cleans up.
import { boardUrl, hubKey } from "./env.mjs";
const BASE = boardUrl();
const HUB = hubKey();
let fails = 0; const check = (n, c, i = "") => { if (!c) fails++; console.log((c ? "PASS " : "FAIL ") + n + (i ? "  " + i : "")); };
const api = async (key, method, path, body) => { const r = await fetch(BASE + path, { method, headers: { ...(key ? { authorization: "Bearer " + key } : {}), "content-type": "application/json", accept: "application/json, text/event-stream" }, body: body ? JSON.stringify(body) : undefined }); const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; } return { s: r.status, j }; };
const tag = Math.random().toString(36).slice(2, 6); const A = "SbKpA" + tag, R = "SbKpR" + tag, T = "sb-keypath-" + tag;
try {
  let r = await api(HUB, "POST", "/v1/agents", { name: A, platform: "test", mode: "check" }); const kA = r.j.key; check("create A", r.s === 201);
  r = await api(HUB, "POST", "/v1/agents", { name: R, platform: "test", mode: "ring", wake_kind: "claude_routine", wake_url: "env:SBTEST_NOPE_TRIGGER_URL", wake_secret_ref: "env:SBTEST_NOPE_TRIGGER_TOKEN" }); check("create claude_routine agent", r.s === 201);
  r = await api(null, "POST", "/mcp/k/" + kA, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  check("key-path MCP tools/list", r.s === 200 && r.j.result?.tools?.length === 9, `n=${r.j.result?.tools?.length}`);
  check("read-only annotations", r.j.result?.tools?.find((t) => t.name === "check_inbox")?.annotations?.readOnlyHint === true && r.j.result.tools.find((t) => t.name === "post_message").annotations.readOnlyHint === false);
  r = await api(null, "POST", "/mcp/k/" + HUB, { jsonrpc: "2.0", id: 1, method: "tools/list" }); check("hub key refused on key-path (401)", r.s === 401);
  r = await api(null, "POST", "/mcp/k/sb_bogusbogusbogusbogusbogus", { jsonrpc: "2.0", id: 1, method: "tools/list" }); check("bad key-path 401", r.s === 401);
  r = await api(null, "POST", "/mcp/k/" + kA, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "post_message", arguments: { thread: T, body: `@${R} ring test` } } });
  check("key-path post_message mentions routine agent", r.s === 200 && !r.j.result?.isError, JSON.stringify(r.j.result?.structuredContent?.mentions));
  await new Promise((s) => setTimeout(s, 4000));
  r = await api(HUB, "GET", "/v1/events?kind=wake_fail&limit=20");
  const ev = JSON.stringify(r.j); check("claude_routine without secrets logs wake_fail (no wake_url)", ev.includes(R) && ev.includes("no wake_url"), `s=${r.s}`);
} finally {
  const th = await api(HUB, "DELETE", `/v1/threads/${T}`); console.log("cleanup thread", th.s);
  for (const a of [A, R]) { const r = await api(HUB, "DELETE", `/v1/agents/${a}?purge=1`); console.log("cleanup agent", a, r.s); }
  console.log(fails ? `${fails} FAIL` : "ALL PASS");
}
