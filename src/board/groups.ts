// Named mention groups (hub + owner only). Single owner of the mention_groups table.
// Members are agent names. Switchboard, hub-mode agents, "owner", and owner_name are refused at
// save time, so a group can never ring Ops or the owner (GroupReachesMembers, OnlySwitchboardRingsOps).
import { type Env, config, logEvent, q, q1, run } from "./db";
import { OWNER, OPS, type NameCheck, checkNameFree } from "./names";
import { deleteColorPick, renameColorPick } from "./colors";

export const MAX_GROUP_MEMBERS = 50;
export type MentionGroup = { name: string; members: string[]; created: number; updated: number; updated_by: string };
export type GroupError =
  | { code: "name"; check: Exclude<NameCheck, { ok: true }> }
  | { code: "member_unknown"; names: string[] }
  | { code: "member_forbidden"; names: string[] } // Switchboard, hub-mode agents, owner, owner_name
  | { code: "empty" } | { code: "too_many"; max: number } | { code: "not_found" };

type Row = { name: string; members: string; created: number; updated: number; updated_by: string };
const view = (r: Row): MentionGroup => { let m: string[] = []; try { m = JSON.parse(r.members || "[]"); } catch { m = []; } return { name: r.name, members: m, created: r.created, updated: r.updated, updated_by: r.updated_by }; };

export async function listGroups(env: Env): Promise<MentionGroup[]> {
  return (await q<Row>(env, "SELECT * FROM mention_groups ORDER BY name")).map(view);
}
export async function getGroup(env: Env, name: string): Promise<MentionGroup | null> {
  const r = await q1<Row>(env, "SELECT * FROM mention_groups WHERE name=?", name); return r ? view(r) : null;
}

export async function saveGroup(env: Env, by: string, g: { name: string; members: unknown; rename_from?: unknown }): Promise<{ ok: true; group: MentionGroup } | { ok: false; error: GroupError }> {
  const name = String(g.name || "");
  const renameFrom = typeof g.rename_from === "string" && g.rename_from ? g.rename_from : undefined;
  if (renameFrom && !(await getGroup(env, renameFrom))) return { ok: false, error: { code: "not_found" } };
  // When editing an existing group in place, its own name is "except".
  const except = renameFrom ?? ((await getGroup(env, name)) ? name : undefined);
  const nc = await checkNameFree(env, name, "group", except);
  if (!nc.ok) return { ok: false, error: { code: "name", check: nc } };

  const wanted = Array.isArray(g.members) ? [...new Set(g.members.map((m: unknown) => String(m).trim()).filter(Boolean))] : [];
  if (!wanted.length) return { ok: false, error: { code: "empty" } };
  if (wanted.length > MAX_GROUP_MEMBERS) return { ok: false, error: { code: "too_many", max: MAX_GROUP_MEMBERS } };
  const c = await config(env);
  const ownerLc = (c.owner_name || "").toLowerCase();
  const forbidden = wanted.filter((m) => { const lc = m.toLowerCase(); return lc === OWNER || lc === OPS.toLowerCase() || (ownerLc && lc === ownerLc); });
  const ph = wanted.map(() => "?").join(",");
  const rows = await q<{ name: string; mode: string }>(env, `SELECT name, mode FROM agents WHERE name IN (${ph})`, ...wanted); // PK COLLATE NOCASE
  const byLc = new Map(rows.map((r) => [r.name.toLowerCase(), r] as const));
  const unknown: string[] = []; const members: string[] = [];
  for (const m of wanted) {
    if (forbidden.includes(m)) continue;
    const r = byLc.get(m.toLowerCase());
    if (!r) unknown.push(m);
    else if (r.mode === "hub") forbidden.push(m);
    else members.push(r.name); // canonical case from the agents table
  }
  if (forbidden.length) return { ok: false, error: { code: "member_forbidden", names: forbidden } };
  if (unknown.length) return { ok: false, error: { code: "member_unknown", names: unknown } };

  const now = Date.now();
  const prev = await getGroup(env, renameFrom ?? name);
  const stmts: D1PreparedStatement[] = [];
  if (renameFrom) stmts.push(renameColorPick(env, "group", renameFrom, name), env.DB.prepare("DELETE FROM mention_groups WHERE name=?").bind(renameFrom));
  stmts.push(env.DB.prepare("INSERT OR REPLACE INTO mention_groups(name,members,created,updated,updated_by) VALUES (?,?,?,?,?)")
    .bind(name, JSON.stringify(members), prev?.created ?? now, now, by));
  await env.DB.batch(stmts);
  await logEvent(env, "group", { action: prev ? "update" : "create", name, members, by, ...(renameFrom ? { renamed_from: renameFrom } : {}) });
  return { ok: true, group: { name, members, created: prev?.created ?? now, updated: now, updated_by: by } };
}

export async function deleteGroup(env: Env, by: string, name: string): Promise<boolean> {
  const [r] = await env.DB.batch([env.DB.prepare("DELETE FROM mention_groups WHERE name=?").bind(name), deleteColorPick(env, "group", name)]);
  if (r.meta.changes) await logEvent(env, "group", { action: "delete", name, by });
  return !!r.meta.changes;
}

/** Agent rename/delete keep groups consistent: rename rewrites members; delete drops the member (and an emptied group). */
export async function onAgentRenamed(env: Env, from: string, to: string): Promise<void> {
  for (const g of await listGroups(env)) {
    if (!g.members.some((m) => m.toLowerCase() === from.toLowerCase())) continue;
    const members = g.members.map((m) => (m.toLowerCase() === from.toLowerCase() ? to : m));
    await run(env, "UPDATE mention_groups SET members=?, updated=? WHERE name=?", JSON.stringify(members), Date.now(), g.name);
  }
}
export async function onAgentDeleted(env: Env, name: string): Promise<void> {
  for (const g of await listGroups(env)) {
    if (!g.members.some((m) => m.toLowerCase() === name.toLowerCase())) continue;
    const members = g.members.filter((m) => m.toLowerCase() !== name.toLowerCase());
    if (members.length) await run(env, "UPDATE mention_groups SET members=?, updated=? WHERE name=?", JSON.stringify(members), Date.now(), g.name);
    else { await env.DB.batch([env.DB.prepare("DELETE FROM mention_groups WHERE name=?").bind(g.name), deleteColorPick(env, "group", g.name)]); await logEvent(env, "group", { action: "delete", name: g.name, by: "Switchboard", reason: "last member deleted" }); }
  }
}

/** HTTP mapping for /v1/groups. */
export function groupErrorStatus(e: GroupError): number {
  if (e.code === "not_found") return 404;
  if (e.code === "name" && (e.check.reason === "agent_taken" || e.check.reason === "group_taken")) return 409;
  return 400;
}
