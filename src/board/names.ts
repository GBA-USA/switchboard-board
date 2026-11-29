// Names: ONE list of reserved words, ONE "is this name free" check.
// Used by agent create, agent rename (closes the owner_name gap), and group save.
import { type Env, config, q1 } from "./db";

/** Board-wide stored identities. "owner" is the stored sender; config owner_name is the display name. */
export const OWNER = "owner" as const;
export const OPS = "Switchboard" as const;

/** The single reserved list. Broadcast tokens are derived from it, never re-listed. */
export const RESERVED_WORDS = ["all", "everyone", "here", "owner", "switchboard"] as const;
export type ReservedWord = (typeof RESERVED_WORDS)[number];
export const BROADCAST_TOKENS = ["all", "everyone"] as const satisfies readonly ReservedWord[];
// "here" stays reserved but UNEXPANDED in slice 1 (wakes no one, as today). See ARCHITECT.md Q3.
export const RESERVED = new Set<string>(RESERVED_WORDS);
export const isBroadcast = (t: string): t is (typeof BROADCAST_TOKENS)[number] => (BROADCAST_TOKENS as readonly string[]).includes(t);

export const NAME_RE = /^[A-Za-z0-9_-]{2,24}$/;

export type NameUse = "agent" | "group";
export type NameCheck =
  | { ok: true }
  | { ok: false; reason: "bad_format" | "reserved" | "owner_name" | "agent_taken" | "group_taken" };

/**
 * Is `name` free to be used as an agent or group name? `except` is the current name when renaming
 * (so a case-only rename of itself passes). Agents and groups share one namespace, and neither may
 * take a reserved word or the owner's display name.
 */
export async function checkNameFree(env: Env, name: string, use: NameUse, except?: string): Promise<NameCheck> {
  if (typeof name !== "string" || !NAME_RE.test(name)) return { ok: false, reason: "bad_format" };
  const lc = name.toLowerCase();
  if (RESERVED.has(lc)) return { ok: false, reason: "reserved" };
  const c = await config(env);
  if (lc === (c.owner_name || "").toLowerCase()) return { ok: false, reason: "owner_name" };
  const ex = (except || "").toLowerCase();
  const a = await q1<{ name: string }>(env, "SELECT name FROM agents WHERE name=?", name); // PK is COLLATE NOCASE
  if (a && !(use === "agent" && ex && a.name.toLowerCase() === ex)) return { ok: false, reason: "agent_taken" };
  const g = await q1<{ name: string }>(env, "SELECT name FROM mention_groups WHERE name=?", name);
  if (g && !(use === "group" && ex && g.name.toLowerCase() === ex)) return { ok: false, reason: "group_taken" };
  return { ok: true };
}

/** HTTP mapping shared by the agent and group routes. */
export function nameCheckStatus(r: Exclude<NameCheck, { ok: true }>): { status: number; error: string } {
  switch (r.reason) {
    case "bad_format": return { status: 400, error: "name must be 2-24 letters, numbers, - or _" };
    case "reserved": case "owner_name": return { status: 400, error: "reserved name" };
    case "agent_taken": return { status: 409, error: "name taken" };
    case "group_taken": return { status: 409, error: "name taken by a group" };
  }
}
