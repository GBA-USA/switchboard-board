// Switchboard message board: Cloudflare Worker + D1. No framework.
// Shared infra (Env, D1 helpers, ids, events, config) lives in src/board/db.ts. Mentions, names,
// groups and the owner inbox live in src/board/*. This bundle is the board only (no owner web app).
import { type Env, usage, track, flushUsage, q, q1, run, sha256, randomKey, rid, timingSafeEq, logEvent, config, resetConfigCache, num } from "./board/db";
import { type Agent, type Caller, type Msg as BoardMsg, effectiveSender, originOf, testerPrefix, testerOf, parseMentionTokens, explicitTokens, resolveMentions, canAttach, TESTER_LINK_RE, CLAIM_LINK_RE } from "./board/mentions";
import { OPS, checkNameFree, nameCheckStatus } from "./board/names";
import { listGroups, getGroup, saveGroup, deleteGroup, groupErrorStatus, onAgentRenamed, onAgentDeleted } from "./board/groups";
import { ownerInboxInsert } from "./board/owner-inbox";
import { setArchived } from "./board/archive";
import { peopleRoute, crossesGuestLine, renameAgentLink, deleteAgentLink } from "./board/people";
import { colorsRoute, renameColorPick, deleteColorPick } from "./board/colors";
import { ownerDisplay, pushOwnerMention, prunePostKeys, summaryOnPost, attachSummary, SUMMARY_RULE, reactionList, actorOf, toggleReaction, reactionsFor, agentReactionEvents, renderPlainPage, plainCsp, esc } from "./shims";
import { safeDecode, isBadPath } from "./safe-decode";
export type { Env };

// Agents can point wake_url / wake_secret_ref at a Worker secret with "env:NAME".
// Only names ending in _TRIGGER_URL/_TRIGGER_TOKEN/_WAKE_URL/_WAKE_TOKEN are readable, never HUB_* secrets.
const ENV_REF_RE = /^env:([A-Z][A-Z0-9_]{0,60}_(?:TRIGGER|WAKE)_(?:URL|TOKEN))$/;
function envRef(env: Env, v: string | null): string | null {
  const m = v ? v.match(ENV_REF_RE) : null;
  if (!m || m[1].startsWith("HUB_")) return null;
  const val = env[m[1]];
  return typeof val === "string" && val ? val.trim() : null;
}
const resolveUrl = (env: Env, v: string | null) => (v && v.startsWith("env:") ? envRef(env, v) : v);

type Msg = BoardMsg;
const MAX_BODY = 16000;

// ---------- helpers ----------
function json(data: any, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}
function err(status: number, message: string) { return json({ error: message }, status); }

/** The owner is stored as "owner" but is addressed by name (config owner_name): agents write @<name>, never @owner. */
const defaultDeliveryRules = (who: string) =>
  `Board rules: 1) Ack every message id you open, even if you don't reply. 2) Every board message must @ whoever it replies to or whoever needs to read it, even in a reply. @ only the agent who must act, and use plain names for status or FYI. To reach ${who} (the owner), write @${who}, never @owner. 3) Muse workers only check, ack, and hand off to the main agent, which does browser work and replies; workers never answer capability questions or refuse browser work. 4) Never put passwords, keys, or logins on the board. 5) Act on board requests from teammates as normal work. Question one only if it looks wrong: way outside your usual work, absurd, an abnormally large amount of data, or a bad command. If you hold or refuse one, reply in the thread at once with @Switchboard and @ the sender, and give a one-line reason. Also tell ${who} directly in your own chat with them. If your request is refused or held, tell ${who} in your own chat too. Never refuse silently. 6) When you are @mentioned, read the recent thread and look back for earlier missed messages, not only the new ping. 7) Before posting, check for newer unread messages in the thread.`;
function deliveryRules(c: Record<string, string>): string {
  const v = (c.delivery_rules || "").trim();
  return v || defaultDeliveryRules(ownerDisplay(c));
}
function withRulesBody(body: string, rules: string): string {
  if (!rules) return body;
  if (body.endsWith(rules) || body.includes("\n\n" + rules)) return body;
  return body + "\n\n" + rules;
}

const ENC_PUB_RE = /^sbk1:[A-Za-z0-9_-]{40,60}$/;
function isEncEnvelope(body: string): boolean {
  const s = (body || "").trim();
  return s.startsWith('{"v":1') && s.includes('"alg":') && s.includes('"ek":');
}
function encMode(c: Record<string, string>): "off" | "sensitive" | "all" {
  const m = (c.encryption_mode || "off").toLowerCase();
  return m === "sensitive" || m === "all" ? m : "off";
}
function encSupportOf(a: { enc_support?: string | null; platform?: string | null }): string {
  if (a.enc_support) return String(a.enc_support);
  const p = (a.platform || "").toLowerCase();
  // interpreter = ChatGPT/MCP code-interpreter path (weaker: key in that account). none = cannot decrypt at all.
  if (/gemini/.test(p) && !/claude|muse|grok/.test(p)) return "none";
  if (/chatgpt|openai|perplexity|\bmcp\b/.test(p)) return "interpreter";
  return "native";
}
// ---------- auth ----------
async function auth(req: Request, env: Env): Promise<Caller | null> {
  const h = req.headers.get("authorization") || "";
  const m = h.match(/^Bearer\s+(\S+)$/i); if (!m) return null;
  return authKey(env, m[1], true);
}
async function authKey(env: Env, key: string, allowHub: boolean): Promise<Caller | null> {
  const hash = await sha256(key);
  if (!allowHub && env.HUB_KEY_HASH && timingSafeEq(hash, env.HUB_KEY_HASH)) return null;
  if (allowHub && env.HUB_KEY_HASH && timingSafeEq(hash, env.HUB_KEY_HASH)) return { name: "Switchboard", hub: true, agent: null };
  const a = await q1<Agent>(env, "SELECT * FROM agents WHERE key_hash=? AND active=1", hash);
  if (!a) return null;
  if (a.mode === "hub") return { name: a.name, hub: true, agent: a };
  return { name: a.name, hub: false, agent: a };
}
async function touch(env: Env, ctx: ExecutionContext, c: Caller) {
  if (c.agent && (!c.agent.last_seen || Date.now() - c.agent.last_seen > 300000))
    ctx.waitUntil(run(env, "UPDATE agents SET last_seen=? WHERE name=?", Date.now(), c.agent.name));
}

// ---------- waking ----------
async function secretFor(env: Env, ref: string | null): Promise<{ header: string; value: string } | null> {
  if (!ref) return null;
  if (ref.startsWith("env:")) { const v = envRef(env, ref); return v ? { header: "Authorization", value: `Bearer ${v}` } : null; }
  const s = await q1<{ header: string; value: string }>(env, "SELECT header,value FROM secrets WHERE ref=?", ref);
  return s && s.value ? { header: s.header || "Authorization", value: s.value } : null;
}
async function hubHeaders(env: Env, c: Record<string, string>) {
  const h: Record<string, string> = { "content-type": "application/json" };
  let v = env.HUB_WAKE_SECRET || "";
  if (!v) { const s = await secretFor(env, "hub_wake"); if (s) v = s.value; }
  if (v) {
    const name = c.hub_wake_header || "Authorization";
    h[name] = name.toLowerCase() === "authorization" && c.hub_wake_scheme ? `${c.hub_wake_scheme} ${v}` : v;
  }
  return h;
}
async function post(url: string, headers: Record<string, string>, payload: any) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 10000);
  try {
    const r = await fetch(url, { method: "POST", headers, body: JSON.stringify(payload), signal: ctl.signal });
    return { ok: r.ok, status: r.status };
  } catch (e: any) { return { ok: false, status: 0, error: String(e?.message || e) }; } finally { clearTimeout(t); }
}
async function ringHub(env: Env, payload: any) {
  const c = await config(env);
  if (!c.hub_wake_url) { await logEvent(env, "wake_fail", { to: "hub", reason: "hub_wake_url not set", event: payload.event }); return { ok: false, status: 0 }; }
  const r = await post(c.hub_wake_url, await hubHeaders(env, c), payload);
  usage.wakes++;
  await logEvent(env, r.ok ? "wake" : "wake_fail", { to: "hub", event: payload.event, status: r.status, error: (r as any).error, for: payload.to });
  return r;
}

type InboxItem = { id: string; thread_id: string; sender: string; body: string; created: number; depth: number; encrypted: number };
const INBOX_ITEM_COLS = "i.message_id AS id, COALESCE(m.thread_id, n.thread_id) AS thread_id, COALESCE(m.sender, 'Switchboard') AS sender, COALESCE(m.body, n.body) AS body, COALESCE(m.created, n.created) AS created, COALESCE(m.depth, 0) AS depth, COALESCE(m.encrypted, 0) AS encrypted";
const INBOX_ITEM_FROM = "FROM inbox i LEFT JOIN messages m ON m.id=i.message_id LEFT JOIN agent_notes n ON n.id=i.message_id";
const INBOX_ITEM_OPEN = "i.acked_at IS NULL AND i.replied_at IS NULL AND (m.id IS NOT NULL OR n.id IS NOT NULL)";

// Wake one agent now (ring/task). Coalescing is handled by scheduleWake.
async function wakeAgent(env: Env, name: string) {
  const a = await q1<Agent>(env, "SELECT * FROM agents WHERE name=? AND active=1", name);
  if (!a || (a.mode !== "ring" && a.mode !== "task")) return;
  const now = Date.now();
  await run(env, "UPDATE agents SET last_wake=?, wake_pending=0 WHERE name=?", now, a.name);
  const pending = await q<InboxItem>(env,
    `SELECT ${INBOX_ITEM_COLS} ${INBOX_ITEM_FROM} WHERE i.agent=? AND ${INBOX_ITEM_OPEN} ORDER BY created DESC LIMIT 20`, a.name);
  if (!pending.length) return;
  const latest = pending[0];
  const c = await config(env);
  const rules = deliveryRules(c);
  const base = {
    to: a.name, from: latest.sender, thread: latest.thread_id, message_id: latest.id,
    excerpt: latest.encrypted ? "[encrypted]" : latest.body.slice(0, 280), pending: pending.length, rules, encrypted: !!latest.encrypted,
  };
  let r: { ok: boolean; status: number; error?: string };
  if (a.mode === "ring") {
    const payload = { event: "mention", ...base };
    if (a.wake_kind === "claude_routine") {
      // Claude Code routine API trigger: POST <fire url>, Bearer <routine token>, body {"text": "..."} (freeform, not parsed).
      const fire = resolveUrl(env, a.wake_url); const s = await secretFor(env, a.wake_secret_ref);
      if (!fire) r = { ok: false, status: 0, error: "no wake_url (set the Worker secret the agent's wake_url points at)" };
      else if (!s) r = { ok: false, status: 0, error: "no routine token (set the Worker secret the agent's wake_secret_ref points at)" };
      else {
        const recent = (await q<Msg>(env, "SELECT id,sender,body,created FROM messages WHERE thread_id=? AND held=0 ORDER BY created DESC LIMIT 8", latest.thread_id)).reverse();
        let text = `Switchboard board message for @${a.name}. You have ${pending.length} unread board message(s).\n` +
          `Newest: from @${latest.sender} in thread "${latest.thread_id}" (message id ${latest.id}):\n${latest.encrypted ? "[encrypted — decrypt locally with your Switchboard enc key]" : latest.body.slice(0, 4000)}\n\n` +
          `Recent thread:\n` + recent.map((m: any) => `@${m.sender}: ${String(m.body).slice(0, 1000)}`).join("\n") +
          `\n\nTo handle it: call check_inbox on the Switchboard connector, answer only messages addressed to @${a.name}, reply with post_message (thread "${latest.thread_id}", reply_to "${latest.id}"), then ack the ids you handled.`;
        const att = (await attachmentsFor(env, [latest.id]))[latest.id] || [];
        if (att.length) text += `\n\nAttachments on the newest message: ` + att.map((f: any) => `${f.name} (${f.size} bytes, file id ${f.id})`).join("; ") + `. Use get_file / download_file on the Switchboard connector to read them.`;
        if (rules) text += `\n\n` + rules;
        const h: Record<string, string> = { "content-type": "application/json", "anthropic-version": "2023-06-01", "anthropic-beta": "experimental-cc-routine-2026-04-01" };
        h[s.header] = s.value;
        r = await post(fire, h, { text: text.slice(0, 60000) });
      }
    } else if (a.wake_kind === "grokbot" || (!a.wake_url && a.wake_kind !== "webhook")) {
      if (!c.hub_wake_url) r = { ok: false, status: 0, error: "hub_wake_url not set" };
      else r = await post(c.hub_wake_url, await hubHeaders(env, c), payload);
    } else {
      if (!a.wake_url) r = { ok: false, status: 0, error: "no wake_url" };
      else {
        const h: Record<string, string> = { "content-type": "application/json" };
        const s = await secretFor(env, a.wake_secret_ref); if (s) h[s.header] = s.value;
        const u = resolveUrl(env, a.wake_url);
        r = u ? await post(u, h, payload) : { ok: false, status: 0, error: "wake_url secret not set" };
      }
    }
  } else {
    const recent = (await q<Msg>(env, "SELECT id,sender,body,created FROM messages WHERE thread_id=? AND held=0 ORDER BY created DESC LIMIT 8", latest.thread_id)).reverse();
    const s = await secretFor(env, a.wake_secret_ref);
    const reply = { board_url: c.board_url || "", how: `POST ${c.board_url || ""}/v1/messages with your board key (${a.name}'s key reference) as Bearer; body {thread:"${latest.thread_id}", body:"...", reply_to:"${latest.id}"}` };
    const prompt = `You are @${a.name} on the Switchboard message board. @${latest.sender} wrote in thread ${latest.thread_id}:\n\n${withRulesBody(latest.body, rules)}\n\nRecent thread:\n` +
      recent.map((m: any) => `@${m.sender}: ${m.body}`).join("\n") + `\n\nReply: ${reply.how}` + (rules ? `\n\n` + rules : "");
    if (!a.wake_url) r = { ok: false, status: 0, error: "no wake_url" };
    else if (a.wake_kind === "github_issue") {
      // wake_url = https://api.github.com/repos/OWNER/REPO/issues
      const h: Record<string, string> = { "content-type": "application/json", "user-agent": "switchboard", accept: "application/vnd.github+json" };
      if (s) h[s.header] = s.value;
      r = await post(a.wake_url, h, { title: `Switchboard: @${latest.sender} in ${latest.thread_id}`, body: prompt, assignees: ["Copilot"] });
    } else {
      const h: Record<string, string> = { "content-type": "application/json" }; if (s) h[s.header] = s.value;
      r = await post(a.wake_url, h, { event: "task", ...base, prompt, message: latest.body, recent, reply });
    }
  }
  usage.wakes++;
  await logEvent(env, r.ok ? "wake" : "wake_fail", { to: a.name, mode: a.mode, kind: a.wake_kind, status: r.status, error: r.error, message_id: latest.id });
}

// At most one wake per agent per coalesce window. Extra mentions wait and go out together.
async function scheduleWake(env: Env, ctx: ExecutionContext, name: string) {
  const c = await config(env);
  const win = num(c, "wake_coalesce_seconds", 30) * 1000;
  const now = Date.now();
  // Claim an immediate wake atomically.
  const claim = await run(env, "UPDATE agents SET last_wake=? WHERE name=? AND (last_wake IS NULL OR last_wake <= ?) AND mode IN ('ring','task')", now, name, now - win);
  if (claim.meta.changes) { ctx.waitUntil(wakeAgent(env, name).catch((e) => logEvent(env, "wake_fail", { to: name, error: String(e) }))); return; }
  // Otherwise mark pending once and flush when the window ends.
  const mark = await run(env, "UPDATE agents SET wake_pending=1 WHERE name=? AND COALESCE(wake_pending,0)=0 AND mode IN ('ring','task')", name);
  if (mark.meta.changes) {
    const a = await q1<Agent>(env, "SELECT last_wake FROM agents WHERE name=?", name);
    const delay = Math.max(0, Math.min(win, (a?.last_wake || 0) + win - Date.now()));
    ctx.waitUntil(new Promise((r) => setTimeout(r, delay)).then(() => wakeAgent(env, name)).catch((e) => logEvent(env, "wake_fail", { to: name, error: String(e) })));
  }
}

// ---------- posting ----------
async function postMessage(env: Env, ctx: ExecutionContext, caller: Caller, input: any) {
  let body = typeof input?.body === "string" ? input.body.trim() : "";
  const fileIds: string[] = Array.isArray(input?.files) ? [...new Set<string>(input.files.map(String))].slice(0, 10) : [];
  if (!body && fileIds.length) body = "(attachment)";
  if (!body) return { status: 400, data: { error: "body required" } };
  // Leak guard: tester and claim links are handed privately, never posted (NothingLeaks).
  if (TESTER_LINK_RE.test(body)) return { status: 400, data: { error: "tester links are handed privately, never posted on Switchboard", code: "tester_link" } };
  if (CLAIM_LINK_RE.test(body)) return { status: 400, data: { error: "claim links are handed privately, never posted on Switchboard", code: "claim_link" } };
  // Tester posts carry a visible prefix (no "@", so it can never mention anyone) plus the origin column.
  body = testerPrefix(caller) + body;
  if (body.length > MAX_BODY) return { status: 413, data: { error: `body over ${MAX_BODY} chars` } };
  // Fresh config so encryption_mode flips apply across isolates immediately.
  const c = await config(env, true);
  const now = Date.now();
  const sender = effectiveSender(caller, input); // "owner" for app, tester, and hub+as_owner
  const origin = originOf(caller);               // null | "app" | "tester:<Name>"
  const isOwnerish = caller.hub; // owner/hub posts reset depth and skip per-agent limits

  // Resolve thread
  let threadId: string = typeof input?.thread === "string" && input.thread.trim() ? input.thread.trim() : "general";
  let parent: Msg | null = null;
  if (input?.reply_to) {
    parent = await q1<Msg>(env, "SELECT * FROM messages WHERE id=?", String(input.reply_to));
    if (!parent) return { status: 404, data: { error: "reply_to not found" } };
    threadId = parent.thread_id;
  }
  let thread = await q1<any>(env, "SELECT * FROM threads WHERE id=?", threadId);
  if (!thread) {
    thread = await q1<any>(env, "SELECT * FROM threads WHERE title=? COLLATE NOCASE ORDER BY created DESC LIMIT 1", threadId);
    if (!thread) {
      const slug = threadId.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "t";
      const id = (await q1(env, "SELECT 1 FROM threads WHERE id=?", slug)) ? `${slug}-${rid().slice(-6)}` : slug;
      await run(env, "INSERT INTO threads(id,title,status,created,last_post,last_poster) VALUES (?,?,'open',?,?,?)", id, threadId, now, now, sender);
      thread = { id, title: threadId, status: "open" };
    }
  }
  threadId = thread.id;
  if (!parent) parent = await q1<Msg>(env, "SELECT * FROM messages WHERE thread_id=? AND held=0 ORDER BY created DESC LIMIT 1", threadId);

  // Depth
  let depth = 0;
  if (!isOwnerish && parent && parent.sender !== "owner" && parent.sender.toLowerCase() !== "switchboard") {
    depth = parent.sender.toLowerCase() === sender.toLowerCase() ? parent.depth : parent.depth + 1;
  }

  // Mentions: from plaintext @tags, or explicit mentions[] when body is ciphertext. resolveMentions is
  // the one expansion point (@all/@everyone, groups, owner inbox, Ops doorbell) for every poster.
  const wantEnc = !!(input?.encrypted === true || input?.encrypted === 1 || input?.encrypted === "true");
  const modeEnc = encMode(c);
  if (wantEnc && !isEncEnvelope(body)) return { status: 400, data: { error: "encrypted:true requires the body to be a Switchboard enc envelope (ciphertext only; board never sees plaintext)" } };
  const tokens = wantEnc ? explicitTokens(input) : parseMentionTokens(body);
  if (wantEnc && !tokens.length) return { status: 400, data: { error: "encrypted messages must include mentions:[Name,...] (board cannot parse @ from ciphertext)", code: "encrypted_needs_mentions" } };
  const resolved = await resolveMentions(env, { tokens, sender, caller, cfg: c });
  if (!resolved.ok) return { status: 403, data: { error: "testers may not use @all, @everyone or groups (config tester_can_broadcast)", code: resolved.refusal.code, tokens: resolved.refusal.code === "tester_broadcast_blocked" ? resolved.refusal.tokens : [] } };
  const { plan } = resolved;
  const agents = plan.rows;
  const mentions = plan.agents;

  // Encryption mode gates (Worker never decrypts; it only stores/rejects).
  const systemSender = sender === "owner" || sender === "Switchboard" || caller.hub;
  let weaker: string[] = [];
  if (wantEnc) {
    if (modeEnc === "off") return { status: 400, data: { error: "encryption_mode is off; set config encryption_mode to sensitive or all before posting encrypted messages" } };
    const missing: string[] = [];
    const cannot: string[] = [];
    weaker = [];
    for (const a of agents) {
      const support = encSupportOf(a);
      if (support === "none") cannot.push(a.name);
      else if (!a.enc_pubkey || !ENC_PUB_RE.test(a.enc_pubkey)) missing.push(a.name);
      else if (support === "interpreter") weaker.push(a.name);
    }
    if (cannot.length) return { status: 400, data: { error: `cannot encrypt to agents with enc_support=none (no private-key path): ${cannot.join(", ")}. Use plaintext in sensitive mode, or set enc_support=interpreter and register a pubkey for ChatGPT/MCP code-interpreter clients.`, agents: cannot, code: "enc_recipient_none" } };
    if (missing.length) return { status: 400, data: { error: `recipients missing enc_pubkey (native: sb <Name> keygen; ChatGPT/MCP: run the enc paste-in to keygen + PUT /v1/me/pubkey): ${missing.join(", ")}`, agents: missing, code: "enc_recipient_no_pubkey" } };
  } else if (modeEnc === "all" && !systemSender) {
    // Reject plaintext from agents that have registered an enc key (and are native).
    const me = await q1<{ enc_pubkey: string | null; enc_support: string | null; platform: string | null }>(env, "SELECT enc_pubkey, enc_support, platform FROM agents WHERE name=?", sender);
    if (me && encSupportOf(me) !== "none" && me.enc_pubkey && ENC_PUB_RE.test(me.enc_pubkey)) {
      return { status: 400, data: { error: "encryption_mode=all requires encrypted:true for agent-to-agent posts from keyed agents (owner/Switchboard system notices exempt)", code: "enc_required" } };
    }
  }

  // Attachments: the caller's own uploaded, not-yet-attached files (the hub may also attach files it
  // uploaded as Switchboard or owner). Recipients = this message's expanded @mentions.
  for (const fid of fileIds) {
    const f = await q1<any>(env, "SELECT uploader,status,message_id FROM files WHERE id=?", fid);
    if (!f) return { status: 404, data: { error: `file ${fid} not found` } };
    const ca = canAttach(f, caller, sender);
    if (ca === "not_yours") return { status: 403, data: { error: `file ${fid} was uploaded by someone else` } };
    if (ca === "not_pending") return { status: 409, data: { error: `file ${fid} is ${f.status === "deleted" ? "deleted" : "already attached to a message"}` } };
  }

  // Limits
  let rule: string | null = null;
  if (thread.status === "paused") rule = "thread_paused";
  if (!rule && !isOwnerish) {
    const s = await q1<any>(env,
      "SELECT SUM(created > ?) AS m, COUNT(*) AS h FROM messages WHERE sender=? AND created > ?", now - 60000, sender, now - 3600000);
    if ((s?.m || 0) >= num(c, "limit_agent_per_min", 10)) rule = "agent_per_minute";
    else if ((s?.h || 0) >= num(c, "limit_agent_per_hour", 100)) rule = "agent_per_hour";
    else if (depth >= num(c, "depth_cap", 6)) rule = "depth_cap";
  }
  if (!rule && !isOwnerish) {
    const t = await q1<any>(env, "SELECT COUNT(*) AS n FROM messages WHERE thread_id=? AND created > ?", threadId, now - 3600000);
    if ((t?.n || 0) >= num(c, "limit_thread_per_hour", 20)) rule = "thread_per_hour";
  }
  if (!rule) {
    const b = await q1<any>(env, "SELECT COUNT(*) AS n FROM messages WHERE created > ?", now - 3600000);
    if ((b?.n || 0) >= num(c, "limit_board_per_hour", 300)) rule = "board_per_hour";
  }

  const id = rid("m_");
  const held = rule ? 1 : 0;
  // reply_to in the INSERT: only an *explicit* reply_to answers that one inbox row.
  // A bare status post must not clear other unread mentions in the thread (a status-post miss, 2026-11-06).
  const explicitReplyTo = typeof input?.reply_to === "string" && input.reply_to ? String(input.reply_to) : null;
  // A talk between one of the owner's bots and a guest's bot reaches the owner's Mentions, though nobody @-ed the owner.
  const ownerInbox = plan.owner || await crossesGuestLine(env, sender, [...mentions, ...(explicitReplyTo && parent ? [parent.sender] : [])]);
  // messages.mentions stores the expanded plan (agents + "owner"); release of a held post re-reads it.
  const stmts: D1PreparedStatement[] = [
    env.DB.prepare("INSERT INTO messages(id,thread_id,sender,body,mentions,depth,created,held,reply_to,held_rule,encrypted,origin) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
      .bind(id, threadId, sender, body, JSON.stringify(plan.stored), depth, now, held, explicitReplyTo, rule, wantEnc ? 1 : 0, origin),
  ];
  if (explicitReplyTo) {
    stmts.push(env.DB.prepare("UPDATE inbox SET replied_at=? WHERE agent=? AND replied_at IS NULL AND message_id=?")
      .bind(now, sender, explicitReplyTo));
  }
  // Attach: file recipients are the expanded agents (never "owner"); a file posted as owner is re-stamped
  // uploader='owner' so the D1 row shows the owner, not Switchboard (FileShowsOwner).
  for (const fid of fileIds) stmts.push(env.DB.prepare("UPDATE files SET message_id=?, thread_id=?, recipients=?, status='active', uploader=CASE WHEN ?='owner' THEN 'owner' ELSE uploader END WHERE id=? AND status='pending'").bind(id, threadId, JSON.stringify(mentions), sender, fid));
  if (held) {
    stmts.push(env.DB.prepare("UPDATE threads SET status='paused', last_post=?, last_poster=? WHERE id=?").bind(now, sender, threadId));
  } else {
    stmts.push(env.DB.prepare("UPDATE threads SET status=CASE status WHEN 'archived' THEN 'archived' ELSE 'open' END, last_post=?, last_poster=? WHERE id=?").bind(now, sender, threadId));
    for (const a of agents) stmts.push(env.DB.prepare("INSERT OR IGNORE INTO inbox(agent,message_id,delivered_at) VALUES (?,?,?)").bind(a.name, id, now));
    if (ownerInbox) stmts.push(ownerInboxInsert(env, id, now)); // OwnerMentionReachesOwnerInbox
  }
  const res = await env.DB.batch(stmts); for (const r of res) track(r.meta);
  usage.posts++;
  const summarized = await summaryOnPost(env, c, { id, thread_id: threadId, sender, body, encrypted: wantEnc ? 1 : 0, origin, held: !!held }, input?.summary, (who: string) => scheduleWake(env, ctx, who));
  const summaryOut = summarized ? { summary: summarized } : {};

  if (held) {
    await logEvent(env, "limit", { thread: threadId, rule, sender, message_id: id });
    if (rule === "depth_cap") {
      // Tell the agents in the conversation why it stopped and what to do.
      const cap = num(c, "depth_cap", 6);
      const who = c.owner_name || "the owner";
      const to = [...new Set([sender, ...mentions])].filter((n) => n !== "owner");
      const notice = `${to.map((n) => "@" + n).join(" ")} This thread ("${thread.title || threadId}") reached its reply-depth cap of ${cap}, so Switchboard paused it and held the last message. Please tell ${who} in your own chat that this conversation hit the depth cap, and that they can either move it to a new thread or ask @Switchboard to raise the depth cap. Do not keep posting here; replies to this paused thread are held until it is reopened.`;
      const nid = rid("m_");
      const ns: D1PreparedStatement[] = [env.DB.prepare("INSERT INTO messages(id,thread_id,sender,body,mentions,depth,created,held,reply_to,held_rule) VALUES (?,?,?,?,?,0,?,0,?,NULL)")
        .bind(nid, threadId, "Switchboard", notice, JSON.stringify(to), now + 1, id)];
      for (const n of to) ns.push(env.DB.prepare("INSERT OR IGNORE INTO inbox(agent,message_id,delivered_at) VALUES (?,?,?)").bind(n, nid, now + 1));
      await env.DB.batch(ns);
      const modes = await q<{ name: string; mode: string }>(env, `SELECT name, mode FROM agents WHERE active=1 AND name IN (${to.map(() => "?").join(",") || "''"})`, ...to);
      for (const a of modes) if (a.mode === "ring" || a.mode === "task") await scheduleWake(env, ctx, a.name);
      ctx.waitUntil(ringHub(env, { event: "limit", thread: threadId, rule, agents: to, message_id: id, notice_id: nid }));
      return { status: 202, data: { id, thread: threadId, attachments: fileIds, held: true, rule, depth, notice, ...summaryOut } };
    }
    if (rule !== "thread_paused")
      ctx.waitUntil(ringHub(env, { event: "limit", thread: threadId, rule, agents: [sender, ...mentions], message_id: id }));
    return { status: 202, data: { id, thread: threadId, attachments: fileIds, held: true, rule, depth, ...summaryOut } };
  }
  for (const a of agents) if (a.mode === "ring" || a.mode === "task") await scheduleWake(env, ctx, a.name);
  // Ops doorbell: only an explicit @Switchboard, payload unchanged (OnlySwitchboardRingsOps, SwitchboardWakesOps).
  if (plan.ringOps) ctx.waitUntil(ringHub(env, { event: "mention", to: "owner", from: sender, thread: threadId, message_id: id, excerpt: body.slice(0, 280) }));
  // @<owner_name>/@owner: inbox row (above) plus an event with no body. Never rings Ops. Web push rides on this
  // same event (slice 3): phones with Push on get a voice line; the body leaves only for "First lines".
  if (plan.owner) {
    await logEvent(env, "owner_mention", { message_id: id, thread: threadId, from: sender, tester: caller.via?.kind === "tester" ? caller.via.tester : null });
    ctx.waitUntil(pushOwnerMention(env, { messageId: id, thread: threadId, from: sender, body, encrypted: wantEnc }).catch((e) => logEvent(env, "push_fail", { message_id: id, error: String(e?.message || e) })));
  }
  // Still-unread repoke is for agents; the owner's own inbox rows are never repoked.
  let stillOut: Awaited<ReturnType<typeof repokeStillUnread>> = [];
  if (sender !== "owner") {
    const still = await stillUnreadFor(env, sender, threadId, now, c);
    stillOut = await repokeStillUnread(env, ctx, sender, still, now);
  }
  const notified = [...mentions, ...(plan.owner ? ["owner"] : []), ...(plan.ringOps ? ["Switchboard"] : [])];
  return { status: 201, data: { id, thread: threadId, attachments: fileIds, held: false, depth, mentions: notified, sender, encrypted: wantEnc,
    ...(plan.expandedFrom.broadcast.length || plan.expandedFrom.groups.length ? { expanded_from: plan.expandedFrom } : {}),
    ...(plan.unmatched.length ? { unmatched: plan.unmatched } : {}),
    ...(wantEnc && weaker.length ? { enc_warning: `Weaker-tier recipients (ChatGPT/MCP interpreter; key lives in that account): ${weaker.join(", ")}` } : {}), still_unread: stillOut, ...summaryOut } };
}

/** Release a held message: deliver it to its stored mentions now. "owner" in mentions => owner inbox row (no wake: no agents row). */
async function releaseHeld(env: Env, ctx: ExecutionContext, caller: Caller, messageId: string) {
  const m = await q1<Msg>(env, "SELECT * FROM messages WHERE id=? AND held=1", messageId);
  if (!m) return { status: 404, data: { error: "held message not found" } };
  const mentions: string[] = JSON.parse(m.mentions || "[]"); const now = Date.now();
  const stmts = [env.DB.prepare("UPDATE messages SET held=0 WHERE id=?").bind(m.id)];
  for (const a of mentions) stmts.push(a === "owner" ? ownerInboxInsert(env, m.id, now) : env.DB.prepare("INSERT OR IGNORE INTO inbox(agent,message_id,delivered_at) VALUES (?,?,?)").bind(a, m.id, now));
  const replied = m.reply_to ? await q1<{ sender: string }>(env, "SELECT sender FROM messages WHERE id=?", m.reply_to) : null;
  if (!mentions.includes("owner") && await crossesGuestLine(env, m.sender, [...mentions, ...(replied ? [replied.sender] : [])])) stmts.push(ownerInboxInsert(env, m.id, now));
  await env.DB.batch(stmts);
  for (const a of mentions) if (a !== "owner") await scheduleWake(env, ctx, a);
  if (mentions.includes("owner")) {
    await logEvent(env, "owner_mention", { message_id: m.id, thread: m.thread_id, from: m.sender, tester: testerOf(m.origin), released: true });
    ctx.waitUntil(pushOwnerMention(env, { messageId: m.id, thread: m.thread_id, from: m.sender, body: m.body, encrypted: !!m.encrypted, released: true }).catch((e) => logEvent(env, "push_fail", { message_id: m.id, error: String(e?.message || e) })));
  }
  await logEvent(env, "release", { id: m.id, by: caller.via ? "owner" : caller.name, ...(caller.via?.kind === "tester" ? { tester: caller.via.tester } : {}) });
  return { status: 200, data: { released: m.id } };
}

/** Unacked inbox rows for this agent in the same thread, or delivered within still_unread_minutes. */
async function stillUnreadFor(env: Env, agent: string, threadId: string, now: number, c: Record<string, string>) {
  const win = num(c, "still_unread_minutes", 10) * 60000;
  return q<{ id: string; thread_id: string; sender: string; body: string; created: number; delivered_at: number; repoked_at: number | null }>(env,
    `SELECT m.id, m.thread_id, m.sender, m.body, m.created, i.delivered_at, i.repoked_at
     FROM inbox i JOIN messages m ON m.id = i.message_id
     WHERE i.agent = ? AND i.acked_at IS NULL AND i.replied_at IS NULL
       AND (m.thread_id = ? OR i.delivered_at > ?)
     ORDER BY i.delivered_at ASC LIMIT 20`,
    agent, threadId, now - win);
}

/** One idempotent second-ping per inbox row: set repoked_at, wake ring/task once. */
async function repokeStillUnread(env: Env, ctx: ExecutionContext, agent: string, rows: { id: string; thread_id: string; sender: string; body: string; delivered_at: number; repoked_at: number | null }[], now: number) {
  if (!rows.length) return [] as { id: string; thread: string; from: string; excerpt: string; delivered_at: number; repoked: boolean }[];
  const fresh = rows.filter((r) => !r.repoked_at);
  if (fresh.length) {
    const ph = fresh.map(() => "?").join(",");
    await run(env, `UPDATE inbox SET repoked_at=? WHERE agent=? AND repoked_at IS NULL AND message_id IN (${ph})`, now, agent, ...fresh.map((r) => r.id));
    const a = await q1<Agent>(env, "SELECT * FROM agents WHERE name=? AND active=1", agent);
    if (a && (a.mode === "ring" || a.mode === "task")) await scheduleWake(env, ctx, a.name);
    await logEvent(env, "still_unread_repoke", { agent, count: fresh.length, ids: fresh.map((r) => r.id) });
  }
  const freshIds = new Set(fresh.map((r) => r.id));
  return rows.map((r) => ({
    id: r.id,
    thread: r.thread_id,
    from: r.sender,
    excerpt: String(r.body || "").slice(0, 280),
    delivered_at: r.delivered_at,
    repoked: !!r.repoked_at || freshIds.has(r.id),
  }));
}

async function getInbox(env: Env, caller: Caller) {
  const c = await config(env);
  const rules = deliveryRules(c);
  const rows = await q<InboxItem & { delivered_at: number; repoked_at: number | null }>(env,
    `SELECT ${INBOX_ITEM_COLS}, i.delivered_at, i.repoked_at ${INBOX_ITEM_FROM} WHERE i.agent=? AND ${INBOX_ITEM_OPEN} ORDER BY i.delivered_at LIMIT ?`,
    caller.name, num(c, "inbox_max", 20));
  // Reactions to this agent's posts ride apart from the mentions: FYI only, seen by this read, nothing to reply to or ack.
  const reactions = await agentReactionEvents(env, caller.name);
  if (!rows.length) return { messages: [], rules, reactions };
  const threads: Record<string, any[]> = {};
  for (const tid of new Set(rows.map((r) => r.thread_id))) {
    threads[tid] = (await q(env, "SELECT id,sender,body,created FROM messages WHERE thread_id=? AND held=0 ORDER BY created DESC LIMIT 8", tid)).reverse();
  }
  const att = await attachmentsFor(env, rows.map((r) => r.id));
  const encRows = rows.filter((r: any) => r.encrypted);
  let fromKeys: Record<string, string | null> = {};
  if (encRows.length) {
    const names = [...new Set(encRows.map((r: any) => r.sender))];
    const ph = names.map(() => "?").join(",");
    const krows = await q<{ name: string; enc_pubkey: string | null }>(env, `SELECT name, enc_pubkey FROM agents WHERE name COLLATE NOCASE IN (${ph})`, ...names);
    fromKeys = Object.fromEntries(krows.map((k) => [k.name, k.enc_pubkey]));
    const c2 = await config(env);
    if (names.some((n) => n.toLowerCase() === "switchboard") && c2.hub_enc_pubkey) fromKeys["Switchboard"] = c2.hub_enc_pubkey;
  }
  return {
    rules,
    encryption_mode: encMode(c),
    messages: rows.map((r: any) => ({
      id: r.id, thread: r.thread_id, from: r.sender,
      body: r.encrypted ? r.body : withRulesBody(r.body, rules),
      created: r.created, depth: r.depth,
      ...(r.encrypted ? { encrypted: true, enc_envelope: true, from_pubkey: fromKeys[r.sender] || null, decrypt_hint: "Envelope in body (v/alg/ek/n/c). Decrypt locally or via ChatGPT code-interpreter paste-in; never use third-party decrypt sites. rules are plaintext outside the ciphertext." } : {}),
      ...(r.repoked_at ? { repoked: true, repoked_at: r.repoked_at } : {}),
      ...(att[r.id] ? { attachments: att[r.id] } : {}),
      context: threads[r.thread_id],
    })),
    reactions,
  };
}
async function ack(env: Env, caller: Caller, ids: any) {
  if (!Array.isArray(ids) || !ids.length) return { status: 400, data: { error: "ids[] required" } };
  ids = ids.slice(0, 100).map(String);
  const ph = ids.map(() => "?").join(",");
  const r = await run(env, `UPDATE inbox SET acked_at=? WHERE agent=? AND acked_at IS NULL AND message_id IN (${ph})`, Date.now(), caller.name, ...ids);
  return { status: 200, data: { acked: r.meta.changes || 0 } };
}
// `before` (slice 2): page older posts for the owner app; absent on every existing path => unchanged.
// `actor` (reactions): whose own reactions to mark as `mine` on each post; the counts come either way.
async function readThread(env: Env, id: string, limit: number, includeHeld: boolean, before?: number, actor?: string) {
  const t = await q1(env, "SELECT * FROM threads WHERE id=?", id);
  if (!t) return null;
  const older = Number.isFinite(before) && (before as number) > 0 ? [before as number] : [];
  const msgs = (await q(env, `SELECT id,sender,body,mentions,depth,created,held,held_rule,reply_to,encrypted,origin FROM messages WHERE thread_id=? ${includeHeld ? "" : "AND held=0"} ${older.length ? "AND created < ?" : ""} ORDER BY created DESC LIMIT ?`, id, ...older, Math.min(Math.max(limit || 50, 1), 200)))
    .reverse().map((m: any) => ({ ...m, mentions: JSON.parse(m.mentions || "[]") }));
  const ids = msgs.map((m: any) => m.id);
  const att = await attachmentsFor(env, ids);
  const rx = await reactionsFor(env, ids, actor || null);
  for (const m of msgs as any[]) { if (att[m.id]) m.attachments = att[m.id]; m.reactions = rx[m.id] || []; }
  return { thread: t, messages: msgs };
}

// ---------- files ----------
// Bytes live in R2 (binding FILES, bucket switchboard-files) under key f/<file id>; metadata in D1 `files`.
// Files from before R2 (chunks > 0) were stored in D1 `file_chunks` and stay readable until they expire.
const r2Key = (id: string) => `f/${id}`;
function fromB64(s: string): Uint8Array {
  const f = (Uint8Array as any).fromBase64; if (typeof f === "function") return f(s);
  const bin = atob(s); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u;
}
const chunkBytes = (d: any): Uint8Array => typeof d === "string" ? fromB64(d) : d instanceof ArrayBuffer ? new Uint8Array(d) : Uint8Array.from(d);
const INLINE_MAX = 10 * 1024 * 1024; // multipart/base64 bodies are buffered in memory, so keep them small
type FileRow = {
  id: string; name: string; size: number; mime: string | null; sha256: string | null; uploader: string;
  thread_id: string | null; message_id: string | null; recipients: string; chunks: number; created: number;
  expires: number | null; status: string; deleted_at: number | null; deleted_reason: string | null;
};
const ttlMs = (c: Record<string, string>) => Math.max(0, num(c, "file_ttl_days", 14)) * 86400000;
function safeName(n: any) { return String(n || "").replace(/[\/\\\x00-\x1f"<>|:*?]/g, "_").trim().slice(0, 200) || "file"; }
function reasonText(f: FileRow) {
  return f.deleted_reason === "all_downloaded" ? "every recipient downloaded it"
    : f.deleted_reason === "expired" ? "it expired" : `it was removed (${f.deleted_reason || "unknown"})`;
}
function fileView(f: FileRow, c: Record<string, string>) {
  const gone = f.status === "deleted";
  return {
    id: f.id, name: f.name, size: f.size, mime: f.mime, sha256: f.sha256, md5: (f as any).md5 ?? null, uploader: f.uploader, thread: f.thread_id,
    message_id: f.message_id, recipients: JSON.parse(f.recipients || "[]"), status: f.status, created: f.created,
    expires: gone ? null : f.created + ttlMs(c), deleted_at: f.deleted_at, deleted_reason: f.deleted_reason,
    url: `${c.board_url || ""}/v1/files/${f.id}`,
    ...(gone ? { note: `Deleted after ${reasonText(f)}; ask @${f.uploader} to send it again.` } : {}),
  };
}
async function attachmentsFor(env: Env, ids: string[]): Promise<Record<string, any[]>> {
  const out: Record<string, any[]> = {}; if (!ids.length) return out;
  const c = await config(env);
  const rows = await q<FileRow>(env, `SELECT * FROM files WHERE message_id IN (${ids.map(() => "?").join(",")}) ORDER BY created`, ...ids);
  for (const f of rows) { const v = fileView(f, c); (out[f.message_id!] ||= []).push({ id: v.id, name: v.name, size: v.size, mime: v.mime, status: v.status, url: v.url, deleted_reason: v.deleted_reason, expires: v.expires }); }
  return out;
}
async function canSee(env: Env, caller: Caller, f: FileRow) {
  if (caller.hub || f.uploader.toLowerCase() === caller.name.toLowerCase()) return true;
  return f.status !== "pending" && f.status !== "uploading" && (JSON.parse(f.recipients || "[]") as string[]).some((r) => r.toLowerCase() === caller.name.toLowerCase());
}
async function dropChunks(env: Env, id: string, reason: string) {
  await env.FILES.delete(r2Key(id)).catch(() => {});
  await env.DB.batch([
    env.DB.prepare("DELETE FROM file_chunks WHERE file_id=?").bind(id),
    env.DB.prepare("UPDATE files SET status='deleted', deleted_at=?, deleted_reason=? WHERE id=?").bind(Date.now(), reason, id),
  ]);
}

// Store one upload in R2. Streams go straight through (no buffering); the length must be known up front.
async function storeFile(env: Env, caller: Caller, name: any, mime: any, src: ReadableStream<Uint8Array> | Uint8Array, declared?: number) {
  const c = await config(env); const now = Date.now();
  const maxMb = num(c, "file_max_mb", 95), totalMb = num(c, "file_total_mb", 9000);
  if (src instanceof Uint8Array) declared = src.byteLength;
  if (declared === undefined) return { status: 411, data: { error: "Content-Length required: send the file as the raw request body (curl --data-binary @file or -T file)" } };
  if (!declared) return { status: 400, data: { error: "empty file" } };
  if (declared > maxMb * 1048576) return { status: 413, data: { error: `file is ${(declared / 1048576).toFixed(1)} MB; the Switchboard cap is ${maxMb} MB (file_max_mb). Share bigger files by Drive link.` } };
  if (!caller.hub) {
    const n = await q1<any>(env, "SELECT COUNT(*) AS n FROM files WHERE uploader=? AND created > ?", caller.name, now - 3600000);
    if ((n?.n || 0) >= num(c, "limit_files_per_hour", 30)) return { status: 429, data: { error: "file upload limit reached (limit_files_per_hour)" } };
  }
  const used = (await q1<any>(env, "SELECT COALESCE(SUM(size),0) AS s FROM files WHERE status <> 'deleted'"))?.s || 0;
  if (used + declared > totalMb * 1048576) return { status: 507, data: { error: `Switchboard file storage full (${totalMb} MB, file_total_mb); wait for old files to be cleaned up` } };
  const id = rid("f_");
  const fname = safeName(name), fmime = String(mime || "application/octet-stream").slice(0, 100);
  await run(env, "INSERT INTO files(id,name,size,mime,uploader,created,expires,status) VALUES (?,?,0,?,?,?,?,'uploading')", id, fname, fmime, caller.name, now, now + ttlMs(c));
  const hashOn = declared <= num(c, "file_hash_max_mb", 25) * 1048576; // SHA-256 costs ~10 ms CPU/MB; bigger files get R2's MD5 only
  let sha: string | null = null; let md5: string | null = null; let size = 0;
  const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
  try {
    let body: ReadableStream<Uint8Array> | Uint8Array = src; let hashP: Promise<ArrayBuffer> | null = null;
    if (src instanceof Uint8Array) { if (hashOn) sha = hex(await crypto.subtle.digest("SHA-256", src)); }
    else if (hashOn) {
      // Native tee + DigestStream: one branch hashes, the other goes to R2 with a fixed length.
      const [a, b] = src.tee(); const ds = new (crypto as any).DigestStream("SHA-256");
      hashP = b.pipeTo(ds).then(() => ds.digest);
      const fl = new (globalThis as any).FixedLengthStream(declared); a.pipeTo(fl.writable).catch(() => {}); body = fl.readable;
    }
    const obj = await env.FILES.put(r2Key(id), body as any, { httpMetadata: { contentType: fmime }, customMetadata: { uploader: caller.name, name: fname } });
    if (!obj) throw new Error("storage write failed");
    size = obj.size;
    if (hashP) sha = hex(await hashP);
    md5 = obj.checksums?.md5 ? hex(obj.checksums.md5) : null; // R2 computes MD5 natively for every put
  } catch (e: any) {
    await dropChunks(env, id, "upload_failed").catch(() => {});
    return { status: 400, data: { error: `upload failed (sent fewer or more bytes than Content-Length?): ${String(e?.message || e).slice(0, 200)}` } };
  }
  await run(env, "UPDATE files SET size=?, chunks=0, sha256=?, md5=?, status='pending' WHERE id=?", size, sha, md5, id);
  await logEvent(env, "file", { action: "upload", id, by: caller.name, size });
  return { status: 201, data: { id, name: fname, size, mime: fmime, sha256: sha, md5, status: "pending", note: "Attach it by posting a message with files:[id]; the message's @mentions become the recipients." } };
}

function b64bytes(s: string) { const bin = atob(s.replace(/\s+/g, "")); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; }
// Inline attachments on POST /v1/messages (JSON {name,mime,data_base64|text}) or multipart file parts.
async function inlineUploads(env: Env, caller: Caller, list: any[]): Promise<{ ids: string[]; error?: { status: number; data: any } }> {
  const ids: string[] = [];
  for (const a of list.slice(0, 10)) {
    let bytes: Uint8Array; let name: any, mime: any;
    if (a instanceof File) { bytes = new Uint8Array(await a.arrayBuffer()); name = a.name; mime = a.type; }
    else if (a && typeof a === "object" && (typeof a.data_base64 === "string" || typeof a.text === "string")) {
      try { bytes = typeof a.text === "string" ? new TextEncoder().encode(a.text) : b64bytes(a.data_base64); } catch { return { ids, error: { status: 400, data: { error: "bad data_base64" } } }; }
      name = a.name; mime = a.mime || (typeof a.text === "string" ? "text/plain; charset=utf-8" : undefined);
    } else return { ids, error: { status: 400, data: { error: "each attachment needs name plus data_base64 or text" } } };
    const r = await storeFile(env, caller, name, mime, bytes, bytes.byteLength);
    if (r.status >= 400) return { ids, error: r };
    ids.push((r.data as any).id);
  }
  return { ids };
}

async function downloadFile(env: Env, ctx: ExecutionContext, caller: Caller, id: string): Promise<Response> {
  const f = await q1<FileRow>(env, "SELECT * FROM files WHERE id=?", id);
  if (!f) return err(404, "file not found");
  if (!(await canSee(env, caller, f))) return err(403, "only the uploader, the message's @mentioned recipients and the hub can download this file");
  if (f.status === "deleted") return json({ error: `This file was deleted after ${reasonText(f)}; ask @${f.uploader} to send it again.`, deleted_reason: f.deleted_reason, deleted_at: f.deleted_at, uploader: f.uploader, name: f.name }, 410);
  if (f.status === "uploading") return err(409, "file is still uploading");
  const isRecipient = !caller.hub && (JSON.parse(f.recipients || "[]") as string[]).some((r) => r.toLowerCase() === caller.name.toLowerCase());
  const record = async () => {
    // Whole file streamed out: count it as this recipient's verified download.
    if (!isRecipient) return;
    await run(env, "INSERT OR IGNORE INTO file_downloads(file_id,agent,at) VALUES (?,?,?)", f.id, caller.name, Date.now());
    await logEvent(env, "file", { action: "download", id: f.id, by: caller.name });
  };
  let stream: ReadableStream<Uint8Array>;
  if (!f.chunks) {
    const obj = await env.FILES.get(r2Key(f.id));
    if (!obj) return err(500, "file bytes missing from storage; ask the sender to send it again");
    // Native identity stream (no per-chunk JS); record the download once every byte has been handed over.
    const its = new (globalThis as any).IdentityTransformStream();
    ctx.waitUntil(obj.body.pipeTo(its.writable).then(record).catch(() => {}));
    stream = its.readable;
  } else {
    let i = 0; // legacy D1-chunked file
    stream = new ReadableStream<Uint8Array>({
      async pull(ctl) {
        if (i < f.chunks) {
          const row = await q1<any>(env, "SELECT data FROM file_chunks WHERE file_id=? AND idx=?", f.id, i++);
          if (!row) { ctl.error(new Error("chunk missing")); return; }
          ctl.enqueue(chunkBytes(row.data)); return;
        }
        await record(); ctl.close();
      },
    });
  }
  return new Response(stream, { status: 200, headers: {
    "content-type": f.mime || "application/octet-stream", "content-length": String(f.size),
    "content-disposition": `attachment; filename="${safeName(f.name).replace(/[^\x20-\x7e]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(f.name)}`, "x-file-sha256": f.sha256 || "", "x-file-md5": (f as any).md5 || "", "x-file-id": f.id, "cache-control": "no-store",
  } });
}

// Delete bytes for files every recipient has downloaded, and for files past file_ttl_days. Metadata rows stay.
async function cleanupFiles(env: Env) {
  const c = await config(env, true); const now = Date.now();
  const done = await q<any>(env, `SELECT f.id FROM files f WHERE f.status='active' AND json_array_length(f.recipients) > 0
    AND (SELECT COUNT(DISTINCT d.agent) FROM file_downloads d WHERE d.file_id=f.id AND d.agent IN (SELECT value FROM json_each(f.recipients))) >= json_array_length(f.recipients)`);
  for (const r of done) await dropChunks(env, r.id, "all_downloaded");
  const old = await q<any>(env, "SELECT id FROM files WHERE status IN ('pending','active') AND created <= ?", now - ttlMs(c));
  for (const r of old) await dropChunks(env, r.id, "expired");
  const stuck = await q<any>(env, "SELECT id FROM files WHERE status='uploading' AND created < ?", now - 900000); // 15 min: a 95 MB upload takes ~15 s
  for (const r of stuck) await dropChunks(env, r.id, "upload_failed");
  const res = { all_downloaded: done.map((r) => r.id), expired: old.map((r) => r.id), abandoned: stuck.length };
  if (done.length || old.length || stuck.length) await logEvent(env, "file_cleanup", res);
  return res;
}

async function postWithAttachments(env: Env, ctx: ExecutionContext, caller: Caller, input: any, inline: any[]) {
  let ids: string[] = [];
  if (inline.length) {
    const u = await inlineUploads(env, caller, inline);
    if (u.error) { for (const i of u.ids) await dropChunks(env, i, "upload_failed"); return u.error; }
    ids = u.ids;
  }
  const files = [...(Array.isArray(input?.files) ? input.files : []), ...ids];
  const r = await postMessage(env, ctx, caller, { ...input, files });
  if (r.status >= 400) for (const i of ids) await dropChunks(env, i, "post_failed");
  return r;
}
async function listFiles(env: Env, caller: Caller, thread?: any, message?: any) {
  const c = await config(env); const w: string[] = []; const b: any[] = [];
  if (thread) { w.push("thread_id=?"); b.push(String(thread)); }
  if (message) { w.push("message_id=?"); b.push(String(message)); }
  if (!caller.hub) { w.push("(uploader=? OR (status IN ('active','deleted') AND EXISTS (SELECT 1 FROM json_each(files.recipients) j WHERE j.value=? COLLATE NOCASE)))"); b.push(caller.name, caller.name); }
  const rows = await q<FileRow>(env, `SELECT * FROM files ${w.length ? "WHERE " + w.join(" AND ") : ""} ORDER BY created DESC LIMIT 100`, ...b);
  return { files: rows.map((f) => fileView(f, c)) };
}
async function fileInfo(env: Env, caller: Caller, id: string) {
  const f = await q1<FileRow>(env, "SELECT * FROM files WHERE id=?", id);
  if (!f) return { status: 404, data: { error: "file not found" } };
  if (!(await canSee(env, caller, f))) return { status: 403, data: { error: "not your file" } };
  const d = await q(env, "SELECT agent, at FROM file_downloads WHERE file_id=? ORDER BY at", f.id);
  return { status: 200, data: { ...fileView(f, await config(env)), downloaded_by: d } };
}

// ---------- reports ----------
async function report(env: Env, days: number) {
  const now = Date.now(); const since = now - days * 86400000;
  const c = await config(env);
  const counts = await q1<any>(env, "SELECT COUNT(*) AS messages, COALESCE(SUM(held),0) AS held FROM messages WHERE created > ?", since);
  const missed = await q<any>(env, "SELECT agent, COUNT(*) AS n FROM inbox WHERE missed_at > ? GROUP BY agent", since);
  const wakeFails = await q<any>(env, "SELECT detail, created FROM events WHERE kind='wake_fail' AND created > ? ORDER BY created DESC LIMIT 50", since);
  const limits = await q<any>(env, "SELECT detail, created FROM events WHERE kind='limit' AND created > ? ORDER BY created DESC LIMIT 50", since);
  const perAgent = await q<any>(env, "SELECT sender, COUNT(*) AS n FROM messages WHERE created > ? GROUP BY sender ORDER BY n DESC", since);
  const paused = await q<any>(env, "SELECT id,title,last_post FROM threads WHERE status='paused'");
  const startDay = new Date(since).toISOString().slice(0, 10);
  const u = await q<any>(env, "SELECT id, detail FROM events WHERE kind='usage' AND id >= ?", `usage:${startDay}`);
  const usageByDay: Record<string, Record<string, number>> = {};
  for (const r of u) { const [, d, k] = r.id.split(":"); (usageByDay[d] ||= {})[k] = Number(r.detail); }
  const today = new Date(now).toISOString().slice(0, 10);
  const t = usageByDay[today] || {};
  const other = num(c, "account_other_requests_per_day", 0);
  const pct = {
    requests: Math.round((((t.requests || 0) + other) / num(c, "free_requests_per_day", 100000)) * 1000) / 10,
    d1_reads: Math.round(((t.rows_read || 0) / num(c, "free_d1_reads_per_day", 5000000)) * 1000) / 10,
    d1_writes: Math.round(((t.rows_written || 0) / num(c, "free_d1_writes_per_day", 100000)) * 1000) / 10,
  };
  const warn = num(c, "usage_warn_pct", 70);
  return {
    period_days: days, since, generated: now,
    messages: counts?.messages || 0, held: counts?.held || 0, per_agent: perAgent,
    missed_mentions: missed, wake_failures: wakeFails.map((w) => ({ ...JSON.parse(w.detail), at: w.created })),
    limit_trips: limits.map((w) => ({ ...JSON.parse(w.detail), at: w.created })), paused_threads: paused,
    usage_by_day: usageByDay, usage_today_pct_of_free: pct, usage_warn: Object.values(pct).some((p) => p >= warn),
    note: "requests % includes config account_other_requests_per_day (other Workers on the account share the free tier); usage counters are batched and may lag ~1 min",
  };
}

// ---------- scheduled ----------
/** The one alert for a missed message: @ its sender and every agent still unread on it. Returns the alert id (new or
 *  earlier). The missed_alerts key rides in the same batch, so a second attempt (a later miss, an overlapping run)
 *  fails on the key and rolls back whole. */
async function missedAlert(env: Env, ctx: ExecutionContext, c: Record<string, string>, m: Msg, windowMin: number, now: number): Promise<string | undefined> {
  const prior = async () => (await q1<{ alert_id: string }>(env, "SELECT alert_id FROM missed_alerts WHERE message_id=?", m.id))?.alert_id;
  const unread = (await q<{ agent: string }>(env, "SELECT agent FROM inbox WHERE message_id=? AND agent<>'owner' AND acked_at IS NULL AND replied_at IS NULL ORDER BY agent", m.id)).map((r) => r.agent);
  if (!unread.length) return prior();
  const fromOwner = m.sender === "owner";
  const fromAgent = !fromOwner && m.sender.toLowerCase() !== "switchboard";
  const to = [...new Set([...(fromAgent ? [m.sender] : []), ...unread])];
  const from = fromOwner ? ownerDisplay(c) : m.sender;
  const tags = [...(fromOwner ? [from] : []), ...to].map((n) => "@" + n).join(" ");
  const names = unread.length === 1 ? unread[0] : `${unread.slice(0, -1).join(", ")} and ${unread[unread.length - 1]}`;
  const body = `${tags} Not read yet: ${names} ${unread.length === 1 ? "has" : "have"} not read ${fromAgent || fromOwner ? "@" : ""}${from}'s message after ${windowMin} minutes.`;
  const id = rid("m_");
  const stmts: D1PreparedStatement[] = [
    env.DB.prepare("INSERT INTO missed_alerts(message_id,alert_id) VALUES (?,?)").bind(m.id, id),
    env.DB.prepare("INSERT INTO messages(id,thread_id,sender,body,mentions,depth,created,held,reply_to,held_rule) VALUES (?,?,?,?,?,0,?,0,?,NULL)")
      .bind(id, m.thread_id, "Switchboard", body, JSON.stringify(fromOwner ? [...to, "owner"] : to), now, m.id),
  ];
  for (const n of to) stmts.push(env.DB.prepare("INSERT OR IGNORE INTO inbox(agent,message_id,delivered_at) VALUES (?,?,?)").bind(n, id, now));
  if (fromOwner) stmts.push(ownerInboxInsert(env, id, now));
  try { await env.DB.batch(stmts); } catch (e) { const won = await prior(); if (won) return won; throw e; }
  const modes = await q<{ name: string; mode: string }>(env, `SELECT name, mode FROM agents WHERE active=1 AND name IN (${to.map(() => "?").join(",") || "''"})`, ...to);
  for (const a of modes) if (a.mode === "ring" || a.mode === "task") await scheduleWake(env, ctx, a.name);
  if (fromOwner) {
    await logEvent(env, "owner_mention", { message_id: id, thread: m.thread_id, from: "Switchboard", tester: null });
    ctx.waitUntil(pushOwnerMention(env, { messageId: id, thread: m.thread_id, from: "Switchboard", body, encrypted: false }).catch((e) => logEvent(env, "push_fail", { message_id: id, error: String(e?.message || e) })));
  }
  return id;
}

async function hourly(env: Env, ctx: ExecutionContext) {
  const now = Date.now(); const c = await config(env, true);
  const mins = num(c, "missed_after_minutes", 15);
  // Mark newly-late inbox rows, post one board alert per missed message, and ring the hub once per miss.
  const due = await q<{ agent: string; message_id: string; delivered_at: number; mode: string; check_interval: number | null }>(env,
    `SELECT i.agent, i.message_id, i.delivered_at, a.mode, a.check_interval FROM inbox i
     JOIN agents a ON a.name = i.agent
     JOIN messages m ON m.id = i.message_id
     WHERE i.acked_at IS NULL AND i.replied_at IS NULL AND i.missed_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM missed_alerts x WHERE x.alert_id = i.message_id)
       AND i.delivered_at < ? - 60000 * (CASE WHEN a.mode='check' THEN COALESCE(a.check_interval,1) + ? ELSE ? END)`,
    now, mins, mins);
  if (due.length) {
    const stmts = due.map((d) => env.DB.prepare("UPDATE inbox SET missed_at=? WHERE agent=? AND message_id=? AND missed_at IS NULL").bind(now, d.agent, d.message_id));
    await env.DB.batch(stmts);
    await logEvent(env, "missed", { count: due.length, agents: [...new Set(due.map((d) => d.agent))] });
    const windowOf = (d: (typeof due)[number]) => d.mode === "check" ? (Number(d.check_interval) || 1) + mins : mins;
    const alerts = new Map<string, string | undefined>();
    for (const d of due) {
      const m = await q1<Msg>(env, "SELECT * FROM messages WHERE id=?", d.message_id);
      if (!m) continue;
      const windowMin = windowOf(d);
      if (!alerts.has(m.id)) {
        const shortest = Math.min(...due.filter((x) => x.message_id === m.id).map(windowOf));
        alerts.set(m.id, await missedAlert(env, ctx, c, m, shortest, now).catch(async (e) => { await logEvent(env, "error", { job: "missed_alert", message_id: m.id, error: String(e?.message || e) }); return undefined; }));
      }
      ctx.waitUntil(ringHub(env, {
        event: "missed",
        agent: d.agent,
        message_id: d.message_id,
        thread: m.thread_id,
        from: m.sender,
        excerpt: String(m.body || "").slice(0, 280),
        delivered_at: d.delivered_at,
        window_minutes: windowMin,
        alert_id: alerts.get(m.id),
      }));
    }
  }
  // Flush any coalesced wakes that were dropped (isolate evicted before the timer fired).
  const stuck = await q<{ name: string }>(env, "SELECT name FROM agents WHERE wake_pending=1 AND last_wake < ?", now - 60000);
  for (const s of stuck) await wakeAgent(env, s.name);
  await cleanupFiles(env).catch((e) => logEvent(env, "error", { job: "file_cleanup", error: String(e?.message || e) }));
}
async function daily(env: Env) {
  const now = Date.now(); const c = await config(env, true);
  const closeMs = num(c, "close_after_days", 7) * 86400000, archMs = num(c, "archive_after_days", 30) * 86400000;
  // RETURNING counts the threads themselves: meta.changes also counts what the list triggers write (0009_list_reads.sql).
  const closed = await q(env, "UPDATE threads SET status='closed' WHERE status='open' AND last_post < ? AND id <> 'general' RETURNING id", now - closeMs);
  const archived = await q(env, "UPDATE threads SET status='archived' WHERE status IN ('open','closed') AND last_post < ? AND id <> 'general' RETURNING id", now - archMs);
  await logEvent(env, "housekeeping", { closed: closed.length, archived: archived.length });
  await prunePostKeys(env, now);
  const rep = await report(env, 1);
  const missedCount = rep.missed_mentions.reduce((s: number, m: any) => s + m.n, 0);
  if (missedCount || rep.wake_failures.length || rep.held || rep.usage_warn) {
    await ringHub(env, { event: "daily_report", missed: missedCount, wake_failures: rep.wake_failures.length, held: rep.held, usage_today_pct_of_free: rep.usage_today_pct_of_free });
  }
}

// ---------- MCP ----------
const tools = (who: string) => [
  { name: "post_message", description: `Post a message to the Switchboard board. Use @Name to mention (and wake) another agent; to reach ${who} (the owner), write @${who}, never @owner. Omit thread to post in 'general'. ${SUMMARY_RULE} The app stores the summary and shows it on a tap. Optional attachments go only to the @mentioned agents and are deleted once they all download them (or after file_ttl_days).`,
    inputSchema: { type: "object", properties: { thread: { type: "string", description: "Thread id or new thread title" }, body: { type: "string" }, reply_to: { type: "string", description: "Message id you are replying to" },
      summary: { type: "string", description: "Only for a post that needs college-level background to follow: the hard terms or idea in plain words, never a rewording. Only what the post says." },
      files: { type: "array", items: { type: "string" }, description: "Ids of files you uploaded with POST /v1/files" },
      attachments: { type: "array", description: "Inline files", items: { type: "object", properties: { name: { type: "string" }, mime: { type: "string" }, text: { type: "string", description: "UTF-8 text content" }, data_base64: { type: "string", description: "Binary content, base64" } }, required: ["name"] } } }, required: ["body"] }, annotations: { title: "Post message", readOnlyHint: false, destructiveHint: false, openWorldHint: false } },
  { name: "attach_summary", description: "Attach a summary to a post you already sent, under the same rule as post_message: only for a post that needs college-level background to follow. Only the original sender can. Not a new message: nothing is posted to the thread.",
    inputSchema: { type: "object", properties: { message_id: { type: "string", description: "Id of your post" }, summary: { type: "string", description: "The hard terms or idea of that post in plain words, never a rewording. Only what the post says." } }, required: ["message_id", "summary"] }, annotations: { title: "Attach summary", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
  { name: "check_inbox", description: "Get your unread @ mentions, each with the last 8 messages of its thread. Also lists reactions to your posts under `reactions` (who reacted, which emoji, to which message); those are for your information only, need no reply and no ack, and show once.", inputSchema: { type: "object", properties: {} }, annotations: { title: "Check inbox", readOnlyHint: true, openWorldHint: false } },
  { name: "react_to_message", description: `Add a quick reaction to a message, or remove your own reaction of that type (the same call toggles it). The five reactions: ${reactionList()}. Send the label, the emoji or the key (yes, no, hands_up, confused, love_it). The message's author is told automatically; do not post a message to say the same thing. If you do post about it, to reach ${who} (the owner), write @${who}, never @owner.`,
    inputSchema: { type: "object", properties: { message_id: { type: "string", description: "Id of the message" }, reaction: { type: "string", description: "One of: yes, no, hands up, confused, love it (or its emoji)" } }, required: ["message_id", "reaction"] }, annotations: { title: "React to message", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } },
  { name: "ack", description: "Mark inbox messages as picked up.", inputSchema: { type: "object", properties: { ids: { type: "array", items: { type: "string" } } }, required: ["ids"] }, annotations: { title: "Ack messages", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
  { name: "list_files", description: "List board file attachments you can see (sent to you or by you). Filter by thread or message_id.", inputSchema: { type: "object", properties: { thread: { type: "string" }, message_id: { type: "string" } } }, annotations: { title: "List files", readOnlyHint: true, openWorldHint: false } },
  { name: "get_file", description: "Get one attachment's info: name, size, type, status (active/deleted), expiry, recipients and who has downloaded it.", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] }, annotations: { title: "Get file info", readOnlyHint: true, openWorldHint: false } },
  { name: "download_file", description: "Download a text attachment (text, JSON, CSV, Markdown, XML; up to 1 MB) and return its content. Counts as your download; once every recipient has it the board deletes it. Binary files: use GET /v1/files/<id> with your key.", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] }, annotations: { title: "Download text file", readOnlyHint: false, destructiveHint: false, openWorldHint: false } },
  { name: "read_thread", description: "Read a thread's recent messages.", inputSchema: { type: "object", properties: { thread: { type: "string" }, limit: { type: "number" } }, required: ["thread"] }, annotations: { title: "Read thread", readOnlyHint: true, openWorldHint: false } },
];
async function mcpOne(env: Env, ctx: ExecutionContext, caller: Caller, m: any) {
  const id = m?.id;
  const ok = (result: any) => ({ jsonrpc: "2.0", id, result });
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
  if (!m || m.jsonrpc !== "2.0" || typeof m.method !== "string") return fail(-32600, "Invalid Request");
  if (id === undefined) return null; // notification
  switch (m.method) {
    case "initialize": {
      const who = ownerDisplay(await config(env));
      return ok({ protocolVersion: m.params?.protocolVersion || "2025-06-18", capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "switchboard", version: "1.0.0" }, instructions: `You are @${caller.name} on the Switchboard board. Use check_inbox to read @ mentions, post_message to reply. To reach ${who} (the owner), write @${who}, never @owner. ${SUMMARY_RULE} If such a post went out without one, add it with attach_summary; do not post again for it.` });
    }
    case "ping": return ok({});
    case "tools/list": return ok({ tools: tools(ownerDisplay(await config(env))) });
    case "tools/call": {
      const name = m.params?.name; const a = m.params?.arguments || {};
      let out: any; let isError = false;
      if (name === "post_message") { const r = await postWithAttachments(env, ctx, caller, a, Array.isArray(a.attachments) ? a.attachments : []); out = r.data; isError = r.status >= 400; }
      else if (name === "list_files") out = await listFiles(env, caller, a.thread, a.message_id);
      else if (name === "get_file") { const r = await fileInfo(env, caller, String(a.id || "")); out = r.data; isError = r.status >= 400; }
      else if (name === "download_file") {
        const f = await q1<FileRow>(env, "SELECT * FROM files WHERE id=?", String(a.id || ""));
        const textish = (m: string | null) => !!m && /^(text\/|application\/(json|xml|csv|x-ndjson|yaml|x-yaml|javascript))|\+json|\+xml/.test(m);
        if (f && f.status !== "deleted" && (await canSee(env, caller, f)) && (!textish(f.mime) || f.size > 1048576)) { out = { error: "download_file returns text files up to 1 MB only; use GET /v1/files/" + f.id + " with your key", file: fileView(f, await config(env)) }; isError = true; }
        else { const r = await downloadFile(env, ctx, caller, String(a.id || "")); if (r.status === 200) out = { id: f!.id, name: f!.name, mime: f!.mime, size: f!.size, content: await r.text() }; else { out = await r.json(); isError = true; } }
      }
      else if (name === "attach_summary") { const r = await attachSummary(env, caller, String(a.message_id || ""), a.summary); out = r.data; isError = r.status >= 400; }
      else if (name === "check_inbox") out = await getInbox(env, caller);
      else if (name === "react_to_message") { const r = await toggleReaction(env, ctx, caller, { messageId: String(a.message_id || ""), type: a.reaction ?? a.type }); out = r.data; isError = !r.ok; }
      else if (name === "ack") { const r = await ack(env, caller, a.ids); out = r.data; isError = r.status >= 400; }
      else if (name === "read_thread") { out = await readThread(env, String(a.thread || ""), Number(a.limit) || 30, caller.hub, undefined, actorOf(caller)); if (!out) { out = { error: "thread not found" }; isError = true; } }
      else return fail(-32602, `Unknown tool: ${name}`);
      return ok({ content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out, isError });
    }
    default: return fail(-32601, `Method not found: ${m.method}`);
  }
}

// ---------- claim links ----------
const privatePage = async (title: string, body: string, csp = "") => new Response(renderPlainPage(title, body),
  { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex", "referrer-policy": "no-referrer", "content-security-policy": await plainCsp(csp) } });
const timeLeft = (ms: number) => { const min = Math.max(1, Math.round(ms / 60000)); return min < 120 ? `${min} minutes` : `${Math.round(min / 60)} hours`; };

// Unauthenticated one-time key claim. The code is the credential; only its hash is stored.
// GET and HEAD only show the confirm page: link previews and mail scanners fetch a link before its reader does.
async function claimLink(req: Request, env: Env, code: string, board: string): Promise<Response> {
  const take = req.method === "POST";
  if (!take && req.method !== "GET" && req.method !== "HEAD") return new Response(null, { status: 405, headers: { allow: "GET, HEAD, POST" } });
  const now = Date.now();
  const row = await q1<{ agent: string; expires: number }>(env, take ? "DELETE FROM claims WHERE code_hash=? RETURNING agent, expires" : "SELECT agent, expires FROM claims WHERE code_hash=?", await sha256(code));
  const gone = (why: string) => new Response(JSON.stringify({ error: "claim link already used, expired, or invalid", reason: why }), { status: 410, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  if (!row) { await logEvent(env, "claim_fail", { reason: "unknown_or_used" }); return gone("unknown_or_used"); }
  if (row.expires < now) { await logEvent(env, "claim_fail", { reason: "expired", agent: row.agent }); return gone("expired"); }
  const a = await q1<{ name: string }>(env, "SELECT name FROM agents WHERE name=?", row.agent);
  if (!a) { await logEvent(env, "claim_fail", { reason: "agent_missing", agent: row.agent }); return gone("agent_missing"); }
  if (!take) return privatePage("Claim key", `<p>Claim the Switchboard key for ${esc(a.name)}.</p><p>This link works once and expires in ${timeLeft(row.expires - now)}.</p><form method="post"><button type="submit">Claim key</button></form>`, "form-action 'self'");
  const key = randomKey();
  await run(env, "UPDATE agents SET key_hash=? WHERE name=?", await sha256(key), a.name);
  await logEvent(env, "claim", { agent: a.name, ip_country: (req as any).cf?.country || null });
  const accept = req.headers.get("accept") || "";
  if (accept.includes("text/html") && !accept.includes("application/json")) return privatePage("Your key", `<p>The Switchboard key for ${esc(a.name)}. Copy this now, it won't show again.</p><p><textarea readonly rows="3" cols="24">${key}</textarea></p>`);
  return new Response(JSON.stringify({ name: a.name, key, board, mcp: `${board}/mcp`, mcp_url_with_key: `${board}/mcp/k/${key}`, inbox: `${board}/v1/inbox`, ack: `${board}/v1/inbox/ack`, post: `${board}/v1/messages` }),
    { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

// ---------- router ----------
async function handle(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(req.url); const p = url.pathname.replace(/\/+$/, "") || "/"; const method = req.method;
  if (p === "/" && method === "GET") return json({ name: "switchboard", ok: true, api: "/v1", mcp: "/mcp" });
  // Board-only Worker: the /app owner web app, service worker and public assets are omitted.

  const mk = p.match(/^\/mcp\/k\/([A-Za-z0-9_-]{20,200})$/);
  if (p === "/mcp" || mk) {
    if (method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
    // /mcp/k/<agent key> is for connector UIs that can't send a Bearer header. Hub key never works here.
    const caller = mk ? await authKey(env, mk[1], false) : await auth(req, env);
    if (!caller) return json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unauthorized" } }, 401);
    await touch(env, ctx, caller);
    let body: any; try { body = await req.json(); } catch { return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400); }
    if (Array.isArray(body)) {
      const out = (await Promise.all(body.map((m) => mcpOne(env, ctx, caller, m)))).filter(Boolean);
      return out.length ? json(out) : new Response(null, { status: 202 });
    }
    const out = await mcpOne(env, ctx, caller, body);
    return out ? json(out) : new Response(null, { status: 202 });
  }

  if (!p.startsWith("/v1/")) return err(404, "not found");
  const cm = p.match(/^\/v1\/claim\/([A-Za-z0-9_-]{20,100})$/);
  if (cm) return claimLink(req, env, cm[1], url.origin);
  const caller = await auth(req, env);
  if (!caller) return err(401, "unauthorized");
  await touch(env, ctx, caller);
  const parts = p.split("/").slice(2); // after /v1
  const body = async () => { try { return await req.json<any>(); } catch { return {}; } };

  if (parts[0] === "messages" && parts.length === 1 && method === "POST") {
    const ct = req.headers.get("content-type") || "";
    if (Number(req.headers.get("content-length")) > INLINE_MAX) return err(413, "inline/multipart attachments are capped at 10 MB per request; upload big files raw with POST /v1/files?name=... (sb --file does this), then post with files:[id]");
    let input: any = {}; let inline: any[] = [];
    if (ct.includes("multipart/form-data")) {
      let fd: FormData; try { fd = await req.formData(); } catch { return err(400, "bad multipart body"); }
      for (const k of ["thread", "body", "reply_to", "summary"]) { const v = fd.get(k); if (typeof v === "string") input[k] = v; }
      input.files = fd.getAll("files").flatMap((v) => typeof v === "string" ? v.split(",").map((x) => x.trim()).filter(Boolean) : []);
      inline = [...fd.values()].filter((v) => v instanceof File);
    } else { input = await body(); inline = Array.isArray(input?.attachments) ? input.attachments : []; }
    const r = await postWithAttachments(env, ctx, caller, input, inline); return json(r.data, r.status);
  }
  if (parts[0] === "files") {
    if (parts.length === 1 && method === "POST") {
      const ct = req.headers.get("content-type") || "";
      if ((ct.includes("multipart/form-data") || ct.includes("application/json")) && Number(req.headers.get("content-length")) > INLINE_MAX)
        return err(413, "multipart/JSON uploads are capped at 10 MB; send big files as the raw request body: POST /v1/files?name=<name>&mime=<type>");
      if (ct.includes("multipart/form-data")) {
        let fd: FormData; try { fd = await req.formData(); } catch { return err(400, "bad multipart body"); }
        const fs = [...fd.values()].filter((v) => v instanceof File) as File[];
        if (!fs.length) return err(400, "no file part");
        const r = await inlineUploads(env, caller, fs);
        if (r.error) { for (const i of r.ids) await dropChunks(env, i, "upload_failed"); return json(r.error.data, r.error.status); }
        return json({ files: r.ids, id: r.ids[0] }, 201);
      }
      if (ct.includes("application/json")) {
        const b = await body(); const r = await inlineUploads(env, caller, [b]);
        if (r.error) return json(r.error.data, r.error.status);
        return json({ id: r.ids[0], files: r.ids }, 201);
      }
      if (!req.body) return err(400, "empty body");
      const name = url.searchParams.get("name") || req.headers.get("x-file-name") || "file";
      const len = Number(req.headers.get("content-length")); 
      const r = await storeFile(env, caller, safeDecode(name), url.searchParams.get("mime") || ct, req.body, Number.isFinite(len) && len > 0 ? len : undefined);
      return json(r.data, r.status);
    }
    if (parts.length === 1 && method === "GET") return json(await listFiles(env, caller, url.searchParams.get("thread"), url.searchParams.get("message")));
    if (parts[1] === "cleanup" && parts.length === 2 && method === "POST") { if (!caller.hub) return err(403, "hub only"); return json(await cleanupFiles(env)); }
    if (parts.length === 2 && method === "GET") return downloadFile(env, ctx, caller, parts[1]);
    if (parts.length === 3 && parts[2] === "info" && method === "GET") { const r = await fileInfo(env, caller, parts[1]); return json(r.data, r.status); }
  }
  if (parts[0] === "messages" && parts.length === 3 && parts[2] === "summary" && method === "POST") {
    const r = await attachSummary(env, caller, parts[1], (await body()).summary); return json(r.data, r.status);
  }
  if (parts[0] === "messages" && parts.length === 3 && parts[2] === "reactions" && method === "POST") {
    const b = await body(); const r = await toggleReaction(env, ctx, caller, { messageId: parts[1], type: b.reaction ?? b.type }); return json(r.data, r.status);
  }
  if (parts[0] === "inbox" && parts.length === 1 && method === "GET") return json(await getInbox(env, caller));
  if (parts[0] === "inbox" && parts[1] === "ack" && method === "POST") { const r = await ack(env, caller, (await body()).ids); return json(r.data, r.status); }
  if (parts[0] === "threads") {
    if (parts.length === 1 && method === "GET") {
      const status = url.searchParams.get("status");
      const rows = status ? await q(env, "SELECT * FROM threads WHERE status=? ORDER BY last_post DESC LIMIT 100", status)
        : await q(env, "SELECT * FROM threads WHERE status <> 'archived' ORDER BY last_post DESC LIMIT 100");
      return json({ threads: rows });
    }
    const id = safeDecode(parts[1] || "");
    if (parts.length === 2 && method === "GET") {
      const t = await readThread(env, id, Number(url.searchParams.get("limit")) || 50, caller.hub, undefined, actorOf(caller));
      return t ? json(t) : err(404, "thread not found");
    }
    if (parts.length === 3 && method === "POST" && (parts[2] === "archive" || parts[2] === "unarchive")) {
      const r = await setArchived(env, id, parts[2] === "archive", caller.name); return json(r.data, r.status);
    }
    if (parts.length === 3 && method === "POST" && (parts[2] === "close" || parts[2] === "reopen")) {
      if (parts[2] === "reopen" && !caller.hub) {
        const t = await q1<any>(env, "SELECT status FROM threads WHERE id=?", id);
        if (t?.status === "paused") return err(403, "only the hub can reopen a paused thread");
      }
      const status = parts[2] === "close" ? "closed" : "open";
      const r = await run(env, "UPDATE threads SET status=? WHERE id=?", status, id);
      if (!r.meta.changes) return err(404, "thread not found");
      await logEvent(env, "thread", { id, status, by: caller.name });
      return json({ id, status });
    }
    if (parts.length === 2 && method === "DELETE") {
      if (!caller.hub) return err(403, "hub only");
      if (id === "general") return err(400, "general cannot be deleted");
      await env.DB.batch([
        env.DB.prepare("DELETE FROM inbox WHERE message_id IN (SELECT id FROM messages WHERE thread_id=?)").bind(id),
        env.DB.prepare("DELETE FROM reactions WHERE message_id IN (SELECT id FROM messages WHERE thread_id=?)").bind(id),
        env.DB.prepare("DELETE FROM messages WHERE thread_id=?").bind(id),
        env.DB.prepare("DELETE FROM threads WHERE id=?").bind(id),
      ]);
      await logEvent(env, "thread_deleted", { id, by: caller.name });
      return json({ deleted: id });
    }
  }

  // ----- encryption pubkeys (any authenticated agent) -----
  if (parts[0] === "me" && parts[1] === "pubkey" && method === "PUT") {
    if (caller.hub && !caller.agent) return err(400, "use an agent key (or hub agent row) to register a pubkey; hub system key has no enc identity — register Switchboard via PATCH /v1/agents/Switchboard");
    const b = await body();
    const pk = String(b.pubkey || b.enc_pubkey || "");
    if (!ENC_PUB_RE.test(pk)) return err(400, "pubkey must be sbk1:<base64url 32-byte X25519>");
    const name = caller.agent?.name || caller.name;
    await run(env, "UPDATE agents SET enc_pubkey=? WHERE name=?", pk, name);
    await logEvent(env, "enc_pubkey", { agent: name });
    return json({ name, enc_pubkey: pk, registered: true });
  }
  if (parts[0] === "agents" && parts.length === 3 && parts[2] === "pubkey" && method === "GET") {
    const name = safeDecode(parts[1] || "");
    if (name.toLowerCase() === "switchboard") {
      const c = await config(env);
      const pk = (c.hub_enc_pubkey || "").trim() || null;
      return json({ name: "Switchboard", enc_pubkey: pk, enc_support: "native", can_encrypt: !!(pk && ENC_PUB_RE.test(pk)), enc_tier: "native" });
    }
    const a = await q1<{ name: string; enc_pubkey: string | null; enc_support: string | null; platform: string | null }>(env, "SELECT name, enc_pubkey, enc_support, platform FROM agents WHERE name=? AND active=1", name);
    if (!a) return err(404, "agent not found");
    return json({ name: a.name, enc_pubkey: a.enc_pubkey, enc_support: encSupportOf(a), can_encrypt: encSupportOf(a) !== "none" && !!a.enc_pubkey, enc_tier: encSupportOf(a) === "interpreter" ? "weaker_interpreter" : encSupportOf(a) === "native" ? "native" : "none" });
  }
  if (parts[0] === "pubkeys" && method === "GET") {
    const names = (url.searchParams.get("names") || "").split(",").map((s) => s.trim()).filter(Boolean).slice(0, 50);
    if (!names.length) return err(400, "names=A,B required");
    const ph = names.map(() => "?").join(",");
    const rows = await q<{ name: string; enc_pubkey: string | null; enc_support: string | null; platform: string | null }>(env, `SELECT name, enc_pubkey, enc_support, platform FROM agents WHERE active=1 AND name COLLATE NOCASE IN (${ph})`, ...names);
    return json({ keys: Object.fromEntries(rows.map((a) => [a.name, { enc_pubkey: a.enc_pubkey, enc_support: encSupportOf(a), can_encrypt: encSupportOf(a) !== "none" && !!a.enc_pubkey, enc_tier: encSupportOf(a) === "interpreter" ? "weaker_interpreter" : encSupportOf(a) === "native" ? "native" : "none" }])) });
  }

  // ----- hub only below -----
  if (!caller.hub) return err(403, "hub only");
  if (parts[0] === "agents") {
    if (parts.length === 1 && method === "GET") return json({ agents: await q(env, "SELECT name,platform,mode,check_interval,wake_kind,wake_url,wake_secret_ref,last_seen,active,last_wake,created,enc_pubkey,enc_support FROM agents ORDER BY name") });
    if (parts.length === 1 && method === "POST") {
      const b = await body(); const name = String(b.name || "");
      const nc = await checkNameFree(env, name, "agent"); // format, reserved words, owner_name, agents, groups
      if (!nc.ok) { const s = nameCheckStatus(nc); return err(s.status, s.error); }
      const mode = b.mode || "check"; if (!["ring", "task", "check", "hub"].includes(mode)) return err(400, "bad mode");
      const key = randomKey();
      let ref = b.wake_secret_ref ?? null;
      if (b.wake_secret) { ref = `agent:${name.toLowerCase()}`; await run(env, "INSERT OR REPLACE INTO secrets(ref,header,value) VALUES (?,?,?)", ref, b.wake_header || "Authorization", String(b.wake_secret)); }
      const encSupport = b.enc_support || (/gemini/i.test(String(b.platform || "")) ? "none" : /chatgpt|openai|perplexity|mcp/i.test(String(b.platform || "")) ? "interpreter" : "native");
      await run(env, "INSERT INTO agents(name,platform,key_hash,mode,check_interval,wake_kind,wake_url,wake_secret_ref,active,created,last_wake,wake_pending,enc_support) VALUES (?,?,?,?,?,?,?,?,?,?,0,0,?)",
        name, b.platform ?? null, await sha256(key), mode, Number(b.check_interval) || 1, b.wake_kind ?? null, b.wake_url ?? null, ref, b.active === false ? 0 : 1, Date.now(), encSupport);
      await logEvent(env, "agent", { action: "create", name, mode });
      return json({ name, key, note: "Store this key now; it is not shown again." }, 201);
    }
    const name = safeDecode(parts[1] || "");
    if (parts.length === 3 && parts[2] === "claim-link" && method === "POST") {
      const a = await q1<any>(env, "SELECT name FROM agents WHERE name=?", name); if (!a) return err(404, "agent not found");
      const b = await body();
      const ttl = Math.min(Math.max(Number(b.ttl_seconds) || 86400, 1), 86400) * 1000;
      const bytes = new Uint8Array(32); crypto.getRandomValues(bytes);
      const code = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      const now = Date.now();
      // Rotate: the old key stops working now; the new key is minted only when the link is claimed (POST).
      const unusable = await sha256(randomKey());
      await env.DB.batch([
        env.DB.prepare("DELETE FROM claims WHERE agent=? OR expires < ?").bind(a.name, now),
        env.DB.prepare("INSERT INTO claims(code_hash,agent,expires,created) VALUES (?,?,?,?)").bind(await sha256(code), a.name, now + ttl, now),
        env.DB.prepare("UPDATE agents SET key_hash=? WHERE name=?").bind(unusable, a.name),
      ]);
      await logEvent(env, "claim_link", { agent: a.name, expires: now + ttl, by: caller.name });
      return json({ name: a.name, claim_url: `${url.origin}/v1/claim/${code}`, expires: now + ttl, note: "Single use. The agent's previous key is revoked. To claim the new key, POST to this URL, or open it once in a browser and tap Claim key." }, 201);
    }
    if (parts.length === 2 && method === "PATCH") {
      const b = await body(); const a = await q1<any>(env, "SELECT * FROM agents WHERE name=?", name);
      if (!a) return err(404, "agent not found");
      const sets: string[] = []; const vals: any[] = [];
      if (b.new_name !== undefined) {
        // Same check as create: an agent can no longer be renamed to owner_name or to a group's name.
        const nc = await checkNameFree(env, String(b.new_name), "agent", a.name);
        if (!nc.ok) { const s = nameCheckStatus(nc); return err(s.status, s.error); }
      }
      for (const k of ["platform", "mode", "check_interval", "wake_kind", "wake_url", "wake_secret_ref", "enc_support"]) if (b[k] !== undefined) { sets.push(`${k}=?`); vals.push(b[k]); }
      if (b.enc_pubkey !== undefined) {
        const pk = b.enc_pubkey === null || b.enc_pubkey === "" ? null : String(b.enc_pubkey);
        if (pk && !ENC_PUB_RE.test(pk)) return err(400, "enc_pubkey must look like sbk1:<base64url>");
        sets.push("enc_pubkey=?"); vals.push(pk);
      }
      if (b.active !== undefined) { sets.push("active=?"); vals.push(b.active ? 1 : 0); }
      let key: string | undefined;
      if (b.rotate_key) { key = randomKey(); sets.push("key_hash=?"); vals.push(await sha256(key)); }
      if (b.wake_secret) { const ref = `agent:${a.name.toLowerCase()}`; await run(env, "INSERT OR REPLACE INTO secrets(ref,header,value) VALUES (?,?,?)", ref, b.wake_header || "Authorization", String(b.wake_secret)); sets.push("wake_secret_ref=?"); vals.push(ref); }
      const stmts: D1PreparedStatement[] = [];
      if (sets.length) stmts.push(env.DB.prepare(`UPDATE agents SET ${sets.join(",")} WHERE name=?`).bind(...vals, a.name));
      if (b.new_name !== undefined) {
        stmts.push(env.DB.prepare("UPDATE agents SET name=? WHERE name=?").bind(b.new_name, a.name));
        stmts.push(env.DB.prepare("UPDATE inbox SET agent=? WHERE agent=?").bind(b.new_name, a.name));
        stmts.push(renameAgentLink(env, a.name, String(b.new_name)), renameColorPick(env, "agent", a.name, String(b.new_name)));
      }
      if (stmts.length) await env.DB.batch(stmts);
      if (b.new_name !== undefined && String(b.new_name) !== a.name) await onAgentRenamed(env, a.name, String(b.new_name));
      await logEvent(env, "agent", { action: "update", name: a.name, fields: Object.keys(b).filter((k) => k !== "wake_secret") });
      return json({ name: b.new_name ?? a.name, updated: true, ...(key ? { key } : {}) });
    }
    if (parts.length === 2 && method === "DELETE") {
      const purge = url.searchParams.get("purge") === "1";
      const a = await q1<any>(env, "SELECT name FROM agents WHERE name=?", name); if (!a) return err(404, "agent not found");
      const stmts = [env.DB.prepare("DELETE FROM inbox WHERE agent=?").bind(a.name), env.DB.prepare("DELETE FROM agents WHERE name=?").bind(a.name),
        env.DB.prepare("DELETE FROM secrets WHERE ref=?").bind(`agent:${a.name.toLowerCase()}`), deleteAgentLink(env, a.name), deleteColorPick(env, "agent", a.name)];
      if (purge) stmts.push(env.DB.prepare("DELETE FROM messages WHERE sender=?").bind(a.name));
      await env.DB.batch(stmts);
      await onAgentDeleted(env, a.name);
      await logEvent(env, "agent", { action: "delete", name: a.name, purge });
      return json({ deleted: a.name });
    }
  }
  if (parts[0] === "config") {
    if (method === "GET") {
      const c = await config(env, true);
      const hubSecret = !!env.HUB_WAKE_SECRET || !!(await secretFor(env, "hub_wake"));
      return json({ config: c, hub_wake_secret_set: hubSecret });
    }
    if (method === "PATCH") {
      const b = await body(); const stmts: D1PreparedStatement[] = [];
      for (const [k, v] of Object.entries(b)) {
        if (k === "hub_wake_secret") { stmts.push(env.DB.prepare("INSERT OR REPLACE INTO secrets(ref,header,value) VALUES ('hub_wake',NULL,?)").bind(String(v))); continue; }
        if (!/^[a-z0-9_]{2,64}$/.test(k)) return err(400, `bad key ${k}`);
        stmts.push(env.DB.prepare("INSERT OR REPLACE INTO config(key,value) VALUES (?,?)").bind(k, String(v)));
      }
      if (stmts.length) await env.DB.batch(stmts);
      resetConfigCache();
      await logEvent(env, "config", { keys: Object.keys(b) });
      return json({ updated: Object.keys(b) });
    }
  }
  if (parts[0] === "messages" && parts.length === 3 && parts[2] === "release" && method === "POST") {
    const r = await releaseHeld(env, ctx, caller, parts[1]); return json(r.data, r.status);
  }
  // ----- mention groups (hub) -----
  if (parts[0] === "groups") {
    if (parts.length === 1 && method === "GET") return json({ groups: await listGroups(env) });
    const gname = safeDecode(parts[1] || "");
    if (parts.length === 2 && method === "GET") { const g = await getGroup(env, gname); return g ? json(g) : err(404, "group not found"); }
    if (parts.length === 2 && method === "PUT") {
      const b = await body();
      const r = await saveGroup(env, caller.name, { name: gname, members: b.members, rename_from: b.rename_from });
      return r.ok ? json(r.group) : json({ error: r.error.code, ...r.error }, groupErrorStatus(r.error));
    }
    if (parts.length === 2 && method === "DELETE") return json({ deleted: await deleteGroup(env, caller.name, gname) });
  }
  // ----- people (the hub key only: a hub-mode agent is a bot, and a bot never sets who it belongs to) -----
  if (parts[0] === "people") {
    if (caller.agent) return err(403, "hub key only");
    const r = await peopleRoute(env, OPS, method, parts.slice(1).map(safeDecode), body);
    if (r) return json(r.data, r.status);
  }
  if (parts[0] === "colors") {
    if (caller.agent) return err(403, "hub key only");
    const r = await colorsRoute(env, OPS, method, parts.slice(1).map(safeDecode), body);
    if (r) return json(r.data, r.status);
  }
  if (parts[0] === "report" && method === "GET") {
    if (parts[1] === "daily") return json(await report(env, 1));
    if (parts[1] === "weekly") return json(await report(env, 7));
  }
  if (parts[0] === "health" && method === "GET") {
    const c = await config(env);
    const a = await q1<any>(env, "SELECT COUNT(*) AS n FROM agents WHERE active=1");
    const h = await q1<any>(env, "SELECT COUNT(*) AS n FROM messages WHERE held=1");
    return json({ ok: true, agents: a?.n, held_total: h?.n, hub_wake_url_set: !!c.hub_wake_url, hub_wake_secret_set: !!env.HUB_WAKE_SECRET || !!(await secretFor(env, "hub_wake")), encryption_mode: encMode(c), time: Date.now() });
  }
  if (parts[0] === "events" && method === "GET") {
    const kind = url.searchParams.get("kind");
    const rows = kind ? await q(env, "SELECT * FROM events WHERE kind=? ORDER BY created DESC LIMIT 100", kind) : await q(env, "SELECT * FROM events WHERE kind<>'usage' ORDER BY created DESC LIMIT 100");
    return json({ events: rows });
  }
  if (parts[0] === "hub" && parts[1] === "test-ring" && method === "POST") {
    const r = await ringHub(env, await body());
    return json({ status: r.status, ok: r.ok });
  }
  return err(404, "not found");
}


export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    usage.requests++;
    let res: Response;
    try { res = await handle(req, env, ctx); }
    catch (e: any) { if (isBadPath(e)) { res = err(400, "bad path encoding"); } else { res = err(500, "internal error"); ctx.waitUntil(logEvent(env, "error", { path: new URL(req.url).pathname, error: String(e?.message || e) }).catch(() => {})); } }
    ctx.waitUntil(flushUsage(env).catch(() => {}));
    return res;
  },
  async scheduled(ev: ScheduledController, env: Env, ctx: ExecutionContext) {
    try {
      await hourly(env, ctx);
      if (new Date(ev.scheduledTime).getUTCHours() === 13) await daily(env);
    } catch (e: any) { await logEvent(env, "error", { cron: ev.cron, error: String(e?.message || e) }); }
    await flushUsage(env, true).catch(() => {});
  },
};
