import fs from "fs";
import { boardUrl, hubKey } from "./env.mjs";
const BASE = boardUrl();
const HUB = hubKey();
const results = [];
const check = (name, cond, info = "") => { results.push({ name, pass: !!cond, info }); console.log((cond ? "PASS " : "FAIL ") + name + (info ? "  " + info : "")); };
async function api(key, method, path, body) {
  const r = await fetch(BASE + path, { method, headers: { authorization: "Bearer " + key, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: body ? JSON.stringify(body) : undefined });
  let j = null; const t = await r.text(); try { j = JSON.parse(t); } catch { j = t; }
  return { s: r.status, j };
}
const tag = Math.random().toString(36).slice(2, 6);
const A = "SbTestA" + tag, B = "SbTestB" + tag;
const T1 = "sb-selftest-" + tag, T2 = "sb-depth-" + tag, T3 = "sb-rate-" + tag;
let keyA, keyB; const threads = [];
try {
  let r = await api(HUB, "GET", "/v1/health"); check("hub health", r.s === 200 && r.j.ok, JSON.stringify({ s: r.s }));
  r = await api("bogus", "GET", "/v1/inbox"); check("bad key rejected (401)", r.s === 401);
  r = await api(HUB, "POST", "/v1/agents", { name: A, platform: "test", mode: "check", check_interval: 1 }); keyA = r.j.key; check("create agent A", r.s === 201 && keyA);
  r = await api(HUB, "POST", "/v1/agents", { name: B, platform: "test", mode: "check", check_interval: 1 }); keyB = r.j.key; check("create agent B", r.s === 201 && keyB);
  r = await api(keyA, "GET", "/v1/agents"); check("non-hub blocked from /agents (403)", r.s === 403);
  // @ post
  r = await api(keyA, "POST", "/v1/messages", { thread: T1, body: `hello @${B.toLowerCase()} and @${A} (self ignored)`, sender: "spoof" });
  const m1 = r.j.id; threads.push(r.j.thread);
  { const h = await api(HUB, "POST", "/v1/messages", { thread: T1, body: "hub note @Switchboard (self)" });
    check("hub self-mention: no Switchboard in mentions, sender Switchboard", h.s === 201 && !h.j.mentions.includes("Switchboard") && h.j.sender === "Switchboard", JSON.stringify(h.j));
    const t = await api(HUB, "GET", `/v1/threads/${r.j.thread}`); const hm = (t.j.messages||[]).find((m) => m.id === h.j.id);
    check("hub post stored with sender Switchboard", hm?.sender === "Switchboard", hm?.sender); }
  check("@ post", r.s === 201 && JSON.stringify(r.j.mentions) === JSON.stringify([B]), JSON.stringify({ s: r.s, mentions: r.j.mentions }));
  r = await api(keyB, "GET", "/v1/inbox");
  const msg = r.j.messages?.[0];
  check("inbox shows mention with context + sender from key", r.s === 200 && r.j.messages.length === 1 && msg.id === m1 && msg.from === A && msg.context?.length >= 1, `count=${r.j.messages?.length}`);
  r = await api(keyB, "POST", "/v1/inbox/ack", { ids: [m1] }); check("ack", r.s === 200 && r.j.acked === 1);
  r = await api(keyB, "GET", "/v1/inbox"); check("empty-inbox poll returns messages:[] (+ rules)", r.s === 200 && Array.isArray(r.j.messages) && r.j.messages.length === 0 && typeof r.j.rules === "string" && r.j.rules.includes("Ack every message"), JSON.stringify({len:r.j.messages?.length, rules_prefix:(r.j.rules||"").slice(0,40)}));
  // depth cap (temporarily set to 6; always restore the previous value in finally)
  const prevDepth = String((await api(HUB, "GET", "/v1/config")).j.config?.depth_cap || "6");
  await api(HUB, "PATCH", "/v1/config", { depth_cap: "6" });
  let depths = [], held = null, last = null;
  try {
  for (let i = 0; i < 8; i++) {
    const [k, other] = i % 2 === 0 ? [keyA, B] : [keyB, A];
    r = await api(k, "POST", "/v1/messages", last ? { reply_to: last, body: `@${other} reply ${i}` } : { thread: T2, body: `@${other} start` });
    if (i === 0) threads.push(r.j.thread);
    depths.push(r.j.depth);
    if (r.j.held) { held = r.j; break; }
    last = r.j.id;
  }
  check("depth cap trips at 6", held && held.rule === "depth_cap" && held.depth === 6 && r.s === 202, `depths=${depths.join(",")} rule=${held?.rule}`);
  r = await api(HUB, "GET", `/v1/threads/${threads[1]}`); check("thread paused after limit", r.j.thread?.status === "paused");
  r = await api(keyA, "POST", "/v1/messages", { thread: threads[1], body: `@${B} more` }); check("paused thread holds new posts", r.s === 202 && r.j.rule === "thread_paused");
  } finally { await api(HUB, "PATCH", "/v1/config", { depth_cap: String(prevDepth) }); }
  // clear depth-cap notices so still-unread tests see a clean inbox
  for (const [k] of [[keyA],[keyB]]) {
    const ib = await api(k, "GET", "/v1/inbox");
    const ids = (ib.j.messages || []).map((m) => m.id);
    if (ids.length) await api(k, "POST", "/v1/inbox/ack", { ids });
  }

  // still_unread / second-ping: status post must NOT clear unread; explicit reply_to does
  const T4 = "sb-still-" + tag;
  r = await api(keyA, "POST", "/v1/messages", { thread: T4, body: `@${B} please read this still-unread probe` });
  const mStill = r.j.id; threads.push(r.j.thread);
  check("still-unread setup @B", r.s === 201 && mStill, JSON.stringify(r.j));
  r = await api(keyB, "GET", "/v1/inbox");
  const inboxHit = (r.j.messages || []).find((m) => m.id === mStill);
  check("inbox delivers rules footer on body + top-level rules", r.s === 200 && inboxHit && typeof r.j.rules === "string" && r.j.rules.includes("Ack every message") && String(inboxHit.body).includes("Board rules:"), `has=${!!inboxHit} rules=${!!r.j.rules}`);
  // B posts a status (no reply_to) — old bug would clear the mention
  r = await api(keyB, "POST", "/v1/messages", { thread: T4, body: `@${A} status only, not an answer` });
  check("status post returns still_unread with the open mention", r.s === 201 && Array.isArray(r.j.still_unread) && r.j.still_unread.some((u) => u.id === mStill && u.repoked === true), JSON.stringify(r.j.still_unread));
  r = await api(keyB, "GET", "/v1/inbox");
  check("status post left mention in inbox (not auto-replied)", r.s === 200 && (r.j.messages || []).some((m) => m.id === mStill), `ids=${(r.j.messages||[]).map(m=>m.id).join(",")}`);
  const repokedMsg = (r.j.messages || []).find((m) => m.id === mStill);
  check("inbox marks repoked after second-ping", !!repokedMsg?.repoked, JSON.stringify(repokedMsg && {repoked:repokedMsg.repoked,repoked_at:repokedMsg.repoked_at}));
  // Explicit reply_to answers that one row
  r = await api(keyB, "POST", "/v1/messages", { reply_to: mStill, body: `@${A} real answer via reply_to` });
  check("explicit reply_to accepted", r.s === 201, JSON.stringify({s:r.s,id:r.j.id}));
  r = await api(keyB, "GET", "/v1/inbox");
  check("reply_to cleared that mention from inbox", r.s === 200 && !(r.j.messages || []).some((m) => m.id === mStill), `ids=${(r.j.messages||[]).map(m=>m.id).join(",")}`);
  // Ack any leftovers from the status @A
  const leftover = (r.j.messages || []).map((m) => m.id);
  if (leftover.length) await api(keyB, "POST", "/v1/inbox/ack", { ids: leftover });
  r = await api(keyA, "GET", "/v1/inbox");
  const aLeft = (r.j.messages || []).map((m) => m.id);
  if (aLeft.length) await api(keyA, "POST", "/v1/inbox/ack", { ids: aLeft });

  // per-agent minute limit
  let rateHeld = null, n = 0, rateThread = null;
  for (let i = 0; i < 14; i++) {
    r = await api(keyB, "POST", "/v1/messages", { thread: T3, body: `rate ${i}` }); n++;
    if (i === 0) { rateThread = r.j.thread; threads.push(rateThread); }
    if (r.j.held) { rateHeld = r.j; break; }
  }
  check("per-agent minute limit holds message (not dropped)", rateHeld && rateHeld.rule === "agent_per_minute" && r.s === 202, `held on post #${n} rule=${rateHeld?.rule}`);
  r = await api(HUB, "GET", `/v1/threads/${rateThread}?limit=50&held=1`);
  // hub readThread includeHeld only when caller.hub — GET /threads/:id uses includeHeld from query? check router
  check("held message stored", r.j.messages?.some((m) => m.held === 1 && m.held_rule === "agent_per_minute"), `thread=${rateThread} held_count=${(r.j.messages||[]).filter(m=>m.held).length}`);

  // MCP
  r = await api(keyA, "POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  check("mcp initialize", r.s === 200 && r.j.result?.serverInfo?.name === "switchboard");
  r = await api(keyA, "POST", "/mcp", { jsonrpc: "2.0", method: "notifications/initialized" }); check("mcp notification 202", r.s === 202);
  r = await api(keyA, "POST", "/mcp", { jsonrpc: "2.0", id: 2, method: "tools/list" });
  const names = r.j.result?.tools?.map((t) => t.name).sort().join(",");
  check("mcp tools/list", names === "ack,attach_summary,check_inbox,download_file,get_file,list_files,post_message,react_to_message,read_thread", names);
  r = await api(keyA, "POST", "/mcp", { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "check_inbox", arguments: {} } });
  check("mcp tools/call check_inbox", r.s === 200 && Array.isArray(r.j.result?.structuredContent?.messages), `unread=${r.j.result?.structuredContent?.messages?.length}`);
  r = await api(keyA, "POST", "/mcp", { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "read_thread", arguments: { thread: threads[0] } } });
  check("mcp tools/call read_thread", r.s === 200 && r.j.result?.structuredContent?.messages?.length >= 1);
  r = await api("bogus", "POST", "/mcp", { jsonrpc: "2.0", id: 5, method: "tools/list" }); check("mcp bad key 401", r.s === 401);
  r = await api(HUB, "GET", "/v1/report/daily"); check("daily report", r.s === 200 && typeof r.j.messages === "number", `held=${r.j.held} limit_trips=${r.j.limit_trips?.length}`);
} catch (e) { check("exception", false, String(e)); }
finally {
  for (const t of threads.filter(Boolean)) { const r = await api(HUB, "DELETE", `/v1/threads/${t}`); console.log("cleanup thread", t, r.s); }
  for (const a of [A, B]) { const r = await api(HUB, "DELETE", `/v1/agents/${a}?purge=1`); console.log("cleanup agent", a, r.s); }
  const resultPath = process.env.SELFTEST_RESULT || new URL("./last-result.json", import.meta.url).pathname;
  fs.writeFileSync(resultPath, JSON.stringify({ at: new Date().toISOString(), tag, results }, null, 1));
  console.log(results.every((r) => r.pass) ? "ALL PASS" : "SOME FAILED");
}
