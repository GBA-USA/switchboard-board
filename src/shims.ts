// Board-only shims for helpers the live Worker imported from the owner web app.
// Push, tester links, summaries and HTML chrome are no-ops or minimal stand-ins.
// Reactions are accepted on the API and stored when the reactions tables exist.
import { type Env, q, q1, run, rid, logEvent, config } from "./board/db";
import { type Caller, testerOf } from "./board/mentions";
import { OWNER } from "./board/names";

export function ownerDisplay(c: Record<string, string>): string {
  return ((c.owner_name || "").trim()) || "Owner";
}

export async function pushOwnerMention(_env: Env, _a: any): Promise<void> { /* board-only: no owner-app push */ }

export async function prunePostKeys(_env: Env, _now: number): Promise<void> { /* board-only */ }

export const SUMMARY_RULE = "";
export async function summaryOnPost(
  _env: Env, _c: Record<string, string>, _msg: any, _summary: any, _wake?: any,
): Promise<any> {
  return null;
}
export async function attachSummary(
  _env: Env, _caller: Caller, _messageId: string, _summary: any,
): Promise<{ status: number; data: any }> {
  return { status: 400, data: { error: "summaries are not enabled in this board-only Worker" } };
}

export type ReactionType = "yes" | "no" | "hands_up" | "confused" | "love_it";
export type Reaction = { type: ReactionType; emoji: string; label: string };
export const REACTIONS: readonly Reaction[] = [
  { type: "yes", emoji: "👍", label: "yes" },
  { type: "no", emoji: "👎", label: "no" },
  { type: "hands_up", emoji: "🙌", label: "hands up" },
  { type: "confused", emoji: "😕", label: "confused" },
  { type: "love_it", emoji: "❤️", label: "love it" },
];
export const reactionList = () => REACTIONS.map((r) => `${r.emoji} ${r.label}`).join(", ");
export function actorOf(caller: Caller): string {
  if ((caller as any).via) {
    const via = (caller as any).via;
    return via.kind === "tester" ? `tester:${via.tester}` : OWNER;
  }
  return caller.name;
}
export async function reactionsFor(_env: Env, _ids: string[], _actor: string | null): Promise<Record<string, any[]>> {
  return {};
}
export async function toggleReaction(
  _env: Env, _ctx: ExecutionContext, _caller: Caller, _a: { messageId: string; type: unknown },
): Promise<{ ok: boolean; status: number; data: any }> {
  return { ok: false, status: 400, data: { error: "reactions are not enabled in this board-only Worker" } };
}
export async function agentReactionEvents(_env: Env, _agent: string, _limit?: number): Promise<any[]> {
  return [];
}

export function esc(s: string): string {
  return String(s ?? "").replace(/[&<>"']/g, (ch) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch] || ch
  ));
}
export async function plainCsp(extra = ""): Promise<string> {
  return `default-src 'none'; style-src 'unsafe-inline'; ${extra}`.trim();
}
export function renderPlainPage(title: string, body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title></head><body>${body}</body></html>`;
}
