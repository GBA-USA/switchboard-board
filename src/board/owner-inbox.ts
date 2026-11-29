// Owner inbox = inbox rows with agent='owner'. No new table. "owner" is reserved so it never gets an
// agents row: scheduleWake('owner') claims nothing, the hourly missed-@ query (JOIN agents) and the
// daily report skip it, and no agent key can read it (getInbox filters on caller.name).
import { type Env, logEvent, q } from "./db";
import { OWNER } from "./names";
import type { Via } from "./mentions";

export type OwnerMentionRow = {
  message_id: string; thread: string; from: string; created: number;
  delivered_at: number; acked_at: number | null; replied_at: number | null;
  tester: string | null; // from messages.origin; app shows a "tester · <name>" chip
};

/** Statement to include in postMessage's existing batch (and the release loop). Not a separate write path. */
export function ownerInboxInsert(env: Env, messageId: string, now: number): D1PreparedStatement {
  return env.DB.prepare("INSERT OR IGNORE INTO inbox(agent,message_id,delivered_at) VALUES (?,?,?)").bind(OWNER, messageId, now);
}

/** Unread = neither acked nor replied to. The thread list (api.ts) and the Mentions badge count the same rows. */
const UNREAD = "acked_at IS NULL AND replied_at IS NULL";

export async function listOwnerMentions(env: Env, opts: { unreadOnly: boolean; limit: number; before?: number }): Promise<OwnerMentionRow[]> {
  const w = ["i.agent=?"]; const b: any[] = [OWNER];
  if (opts.unreadOnly) w.push(UNREAD);
  if (opts.before) { w.push("i.delivered_at < ?"); b.push(opts.before); }
  const limit = Math.min(Math.max(opts.limit || 50, 1), 200);
  const rows = await q<any>(env,
    `SELECT i.message_id, m.thread_id, m.sender, m.created, i.delivered_at, i.acked_at, i.replied_at, m.origin
     FROM inbox i JOIN messages m ON m.id=i.message_id WHERE ${w.join(" AND ")} ORDER BY i.delivered_at DESC LIMIT ?`, ...b, limit);
  return rows.map((r) => ({
    message_id: r.message_id, thread: r.thread_id, from: r.sender, created: r.created,
    delivered_at: r.delivered_at, acked_at: r.acked_at, replied_at: r.replied_at,
    tester: typeof r.origin === "string" && r.origin.startsWith("tester:") ? r.origin.slice(7) : null,
  }));
}

export async function countOwnerUnread(env: Env): Promise<number> {
  return (await q<{ n: number }>(env, `SELECT COUNT(*) AS n FROM inbox WHERE agent=? AND ${UNREAD}`, OWNER))[0]?.n ?? 0;
}

// The acks count rows with RETURNING: D1's meta.changes also counts the list revision write a trigger makes on every
// owner inbox change (migrations/0009_list_reads.sql).

/** Explicit owner action: a tap on Mark read (ids, at most 100). */
export async function ackOwnerMentions(env: Env, ids: unknown, by: Via): Promise<number> {
  const list = Array.isArray(ids) ? ids.slice(0, 100).map(String) : [];
  if (!list.length) return 0;
  const ph = list.map(() => "?").join(",");
  const n = (await q(env, `UPDATE inbox SET acked_at=? WHERE agent=? AND acked_at IS NULL AND message_id IN (${ph}) RETURNING message_id`, Date.now(), OWNER, ...list)).length;
  if (n) await logEvent(env, "owner_ack", { count: n, ids: list, email: by.email });
  return n;
}

/** The owner opened a thread (thread) or tapped Mark all read (all). upTo is the newest delivered_at the owner was shown,
 *  so a mention delivered after it stays unread. Only the owner app's explicit POST calls this; GETs never do. */
export type OwnerReadScope = { thread: string; upTo: number } | { all: true; upTo: number };
export async function readOwnerMentions(env: Env, scope: OwnerReadScope, by: Via): Promise<number> {
  const inThread = "thread" in scope ? " AND message_id IN (SELECT id FROM messages WHERE thread_id=?)" : "";
  const n = (await q(env, `UPDATE inbox SET acked_at=? WHERE agent=? AND ${UNREAD} AND delivered_at<=?${inThread} RETURNING message_id`,
    Date.now(), OWNER, scope.upTo, ...("thread" in scope ? [scope.thread] : []))).length;
  if (n) await logEvent(env, "owner_ack", { count: n, ...("thread" in scope ? { thread: scope.thread } : { all: true }), up_to: scope.upTo, email: by.email });
  return n;
}
