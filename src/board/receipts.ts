// Receipts (slice 2): read-only joins on inbox rows, attached to owner/hub thread reads so the app can
// show delivered / seen / replied / missed per mentioned agent. Nothing here writes. In particular a
// thread GET never acks anything: the owner's own rows are acked only by the owner app's explicit POSTs
// (/app/api/mentions/ack on Mark read, /app/api/mentions/read once a thread's posts are shown), and agent
// rows only by the agent itself (SeenMeansAcked).
import { type Env, q } from "./db";

export type MentionReceipt = {
  agent: string; // agent name or "owner"
  delivered_at: number; acked_at: number | null; replied_at: number | null; missed_at: number | null;
};
export type ReceiptState = "delivered" | "acked" | "replied" | "missed";

/** replied > acked > missed > delivered */
export function receiptState(r: MentionReceipt): ReceiptState {
  if (r.replied_at) return "replied";
  if (r.acked_at) return "acked";
  if (r.missed_at) return "missed";
  return "delivered";
}

export async function receiptsFor(env: Env, messageIds: string[]): Promise<Record<string, (MentionReceipt & { state: ReceiptState })[]>> {
  const out: Record<string, (MentionReceipt & { state: ReceiptState })[]> = {};
  const ids = [...new Set(messageIds)].slice(0, 500);
  if (!ids.length) return out;
  const ph = ids.map(() => "?").join(",");
  const rows = await q<MentionReceipt & { message_id: string }>(env,
    `SELECT message_id, agent, delivered_at, acked_at, replied_at, missed_at FROM inbox WHERE message_id IN (${ph}) ORDER BY agent`, ...ids);
  for (const r of rows) {
    const { message_id, ...rest } = r;
    (out[message_id] ||= []).push({ ...rest, state: receiptState(rest) });
  }
  return out;
}
