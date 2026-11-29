// Mentions: the one expansion point. Replaces the inline `raw -> agents -> notifyHub` block in
// postMessage. Input: tokens (from the body, or explicit mentions[] for encrypted posts). Output:
// everything the post path needs. Callers never re-implement expansion, exclusions, or the
// Ops/owner split. Each rule maps to a TLA+ rule in /workspace/switchboard-app-statecharts.
import { type Env, config, q } from "./db";
import { OWNER, OPS, isBroadcast } from "./names";

export type Agent = {
  name: string; platform: string | null; mode: string; check_interval: number | null;
  wake_kind: string | null; wake_url: string | null; wake_secret_ref: string | null;
  last_seen: number | null; active: number; last_wake: number | null; wake_pending: number | null;
  enc_pubkey: string | null; enc_support: string | null;
};
/** The agent fields the post path needs for wakes and the encryption gate. */
export type AgentRow = Pick<Agent, "name" | "mode" | "enc_pubkey" | "enc_support" | "platform">;
export type Msg = {
  id: string; thread_id: string; sender: string; body: string; mentions: string; depth: number; created: number; held: number;
  reply_to: string | null; encrypted?: number | null; origin?: string | null;
};
/** Tester name carried in messages.origin, or null. */
export const testerOf = (origin: string | null | undefined): string | null => (typeof origin === "string" && origin.startsWith("tester:") ? origin.slice(7) : null);

/** Provenance. `via` can ONLY be set by the /app gateway (principal.boardCallerFor). Bearer auth,
 *  /mcp, and request JSON never set it. Absent on every existing path => old behavior. */
export type Via =
  | { kind: "app"; email: string }                                               // the owner through Access
  | { kind: "tester"; email: string | null; tester: string; grantId: string };  // tester session, posts as owner (email null = build-phase no-Access link)

export type Caller = {
  name: string;          // "Switchboard" for hub key; agent name otherwise
  hub: boolean;
  agent: Agent | null;
  via?: Via;
};

/** The one place that decides the stored sender. Used by postMessage AND file attach (FileShowsOwner). */
export function effectiveSender(caller: Caller, input: { as_owner?: unknown }): string {
  if (caller.via) return OWNER;
  if (caller.hub && input?.as_owner) return OWNER;
  return caller.name;
}

/** messages.origin value. null keeps today's semantics. */
export type Origin = null | "app" | `tester:${string}`;
export function originOf(caller: Caller): Origin {
  if (!caller.via) return null;
  return caller.via.kind === "app" ? "app" : `tester:${caller.via.tester}`;
}

/** Visible body prefix for tester posts. No "@" so it can never mention anyone. */
export function testerPrefix(caller: Caller): string {
  return caller.via?.kind === "tester" ? `[tester: ${caller.via.tester}] ` : "";
}

/** Matches /app/t/<code>. postMessage returns 400 "tester links are handed privately". */
export const TESTER_LINK_RE: RegExp = /\/app\/t\/[A-Za-z0-9_-]{20,}/;
export const CLAIM_LINK_RE: RegExp = /\/v1\/claim\/[A-Za-z0-9_-]{20,}/;

export function parseMentionTokens(body: string): string[] {
  const out = new Set<string>();
  for (const m of body.matchAll(/(^|[^A-Za-z0-9_@.-])@([A-Za-z0-9_-]{2,24})/g)) out.add(m[2].toLowerCase());
  return [...out];
}
export function explicitTokens(input: { mentions?: unknown }): string[] {
  const list = Array.isArray(input?.mentions) ? input.mentions.map((x: unknown) => String(x).trim().toLowerCase()).filter(Boolean) : [];
  return [...new Set<string>(list)];
}

export type MentionPlan = {
  /** Inbox row + scheduleWake for each. Expanded from names, @all/@everyone, and groups.
   *  Never contains: the sender, "Switchboard", any mode='hub' agent, or "owner". Deduped, case-preserved. */
  agents: string[];
  /** The rows behind `agents` (mode for wakes, enc fields for the encryption gate). Same order. */
  rows: AgentRow[];
  /** Write inbox(agent='owner') row + owner_mention event. Never rings Ops. (OwnerMentionReachesOwnerInbox) */
  owner: boolean;
  /** Ring the Ops doorbell. True ONLY for an explicit @switchboard token. (OnlySwitchboardRingsOps, SwitchboardWakesOps) */
  ringOps: boolean;
  /** What the author typed that expanded, for audit and the app's "this will notify X, Y" line. Body is untouched. */
  expandedFrom: { broadcast: ("all" | "everyone")[]; groups: string[] };
  /** Value written to messages.mentions: agents + ("owner" if owner). Release of a held post re-reads this. */
  stored: string[];
  /** Tokens that matched nothing (e.g. @here in slice 1, typos). */
  unmatched: string[];
};

export type MentionRefusal =
  | { code: "tester_broadcast_blocked"; tokens: string[] } // testers: @all/@group off unless tester_can_broadcast=1
  | { code: "encrypted_needs_mentions" };

/**
 * Rules:
 *  - @switchboard            -> ringOps = true when the sender is not Ops itself (caller.hub && !caller.via).
 *                               App/tester posts DO ring (today's code would not: owner posts never ring).
 *  - @owner / @<owner_name>  -> owner = true unless the sender is owner. Never ringOps.
 *  - @all / @everyone        -> every active agent, minus the sender, minus Switchboard and mode='hub'.
 *  - @<group>                -> its members, same exclusions. Groups can never contain Switchboard/owner.
 *  - @<agent>                -> as today (active, not the sender).
 *  - @here                   -> unmatched in slice 1.
 */
export async function resolveMentions(env: Env, args: {
  tokens: string[];
  sender: string;
  caller: Caller;
  cfg?: Record<string, string>;
}): Promise<{ ok: true; plan: MentionPlan } | { ok: false; refusal: MentionRefusal }> {
  const { sender, caller } = args;
  const c = args.cfg || (await config(env));
  const ownerLc = (c.owner_name || "").toLowerCase();
  const senderLc = sender.toLowerCase();
  const tokens = [...new Set(args.tokens.map((t) => t.toLowerCase()))];

  const broadcast: ("all" | "everyone")[] = [];
  let hasOps = false, hasOwner = false;
  const named: string[] = [];
  for (const t of tokens) {
    if (t === OPS.toLowerCase()) hasOps = true;
    else if (t === OWNER || (ownerLc && t === ownerLc)) hasOwner = true;
    else if (isBroadcast(t)) broadcast.push(t);
    else named.push(t); // agent, group, "here", or a typo
  }

  // One read of the active roster; matching happens in memory (the board has ~10 agents).
  const roster = await q<AgentRow>(env, "SELECT name, mode, enc_pubkey, enc_support, platform FROM agents WHERE active=1");
  const eligible = (a: AgentRow) => a.mode !== "hub" && a.name.toLowerCase() !== OPS.toLowerCase() && a.name.toLowerCase() !== OWNER && a.name.toLowerCase() !== senderLc;
  const byLc = new Map(roster.map((a) => [a.name.toLowerCase(), a] as const));

  const picked = new Map<string, AgentRow>(); // lc -> row, insertion order = output order
  const add = (a: AgentRow | undefined) => { if (a && eligible(a) && !picked.has(a.name.toLowerCase())) picked.set(a.name.toLowerCase(), a); };

  const groupsUsed: string[] = [];
  const unmatched: string[] = [];
  const leftover: string[] = [];
  for (const t of named) { if (byLc.has(t)) add(byLc.get(t)); else leftover.push(t); }
  if (leftover.length) {
    const ph = leftover.map(() => "?").join(",");
    const groups = await q<{ name: string; members: string }>(env, `SELECT name, members FROM mention_groups WHERE name IN (${ph})`, ...leftover); // PK COLLATE NOCASE
    const gByLc = new Map(groups.map((g) => [g.name.toLowerCase(), g] as const));
    for (const t of leftover) {
      const g = gByLc.get(t);
      if (!g) { unmatched.push(t); continue; }
      groupsUsed.push(g.name);
      let members: string[] = []; try { members = JSON.parse(g.members || "[]"); } catch { members = []; }
      for (const m of members) add(byLc.get(String(m).toLowerCase()));
    }
  }
  if (broadcast.length) for (const a of roster) add(a);

  // Testers may not fan out unless Ops turned it on.
  if (caller.via?.kind === "tester" && (broadcast.length || groupsUsed.length) && c.tester_can_broadcast !== "1") {
    return { ok: false, refusal: { code: "tester_broadcast_blocked", tokens: [...broadcast, ...groupsUsed.map((g) => g.toLowerCase())] } };
  }

  const rows = [...picked.values()];
  const agents = rows.map((a) => a.name);
  const owner = hasOwner && senderLc !== OWNER;
  const opsItself = caller.hub && !caller.via;
  const ringOps = hasOps && !opsItself;
  return { ok: true, plan: { agents, rows, owner, ringOps, expandedFrom: { broadcast, groups: groupsUsed }, stored: owner ? [...agents, OWNER] : agents, unmatched } };
}

/** Files: attach check. The hub may attach a file it uploaded as Switchboard OR as owner; everyone else only their own. */
export function canAttach(file: { uploader: string; status: string; message_id: string | null }, caller: Caller, sender: string): "ok" | "not_yours" | "not_pending" {
  const up = file.uploader.toLowerCase();
  const mine = up === sender.toLowerCase() || up === caller.name.toLowerCase() || (caller.hub && (up === OPS.toLowerCase() || up === OWNER));
  if (!mine) return "not_yours";
  if (file.status !== "pending" || file.message_id) return "not_pending";
  return "ok";
}
