// Colors: the chat color the owner (or Switchboard, with the hub key) picked for an agent, a group, or a person.
// Single owner of the color_picks table. Only /v1/colors (hub key) reaches colorsRoute.
// No pick keeps the default look: an agent's hashed palette color, a group's own style, a guest bot's color on its person.
import { type Env, logEvent, q, q1 } from "./db";
import { OPS } from "./names";
import { PALETTE, agentColor } from "./palette";

type ColorKind = "agent" | "group" | "person";
const SUBJECTS: Record<ColorKind, { table: string; key: string }> = {
  agent: { table: "agents", key: "name" },
  group: { table: "mention_groups", key: "name" },
  person: { table: "people", key: "id" },
};
const isKind = (k: string): k is ColorKind => Object.hasOwn(SUBJECTS, k);

/** What the screens paint with. Agents always have a color; a group or a person has one only when it was picked. */
type ColorMaps = { colors: Record<string, string>; group_colors: Record<string, string>; person_colors: Record<string, string> };
/** One row of the Colors settings: `color` is the pick, `default` is what shows without one (null: the group's own style). */
type ColorItem = { kind: ColorKind; key: string; name: string; color: string | null; default: string | null };
type Pick = { kind: ColorKind; key: string; color: string };

const keyOf = (kind: ColorKind, key: string) => `${kind}:${key.toLowerCase()}`;
const picksOf = async (env: Env) => new Map((await q<Pick>(env, "SELECT kind, key, color FROM color_picks")).map((p) => [keyOf(p.kind, p.key), p]));
const pickIn = (picks: Map<string, Pick>, kind: ColorKind, key: string) => picks.get(keyOf(kind, key))?.color ?? null;
const pickedMap = (picks: Map<string, Pick>, kind: ColorKind) => Object.fromEntries([...picks.values()].filter((p) => p.kind === kind).map((p) => [p.key, p.color]));

async function colorMapsFrom(env: Env, picks: Map<string, Pick>): Promise<ColorMaps> {
  const agents = await q<{ name: string }>(env, "SELECT name FROM agents WHERE active=1 ORDER BY name");
  return {
    colors: Object.fromEntries(agents.map((a) => [a.name, pickIn(picks, "agent", a.name) ?? agentColor(a.name)])),
    group_colors: pickedMap(picks, "group"),
    person_colors: pickedMap(picks, "person"),
  };
}
export const colorMaps = async (env: Env) => colorMapsFrom(env, await picksOf(env));

/** An agent's color on its notification icon: the pick, else the palette hash. */
export async function agentColorOf(env: Env, name: string): Promise<string> {
  return (await q1<{ color: string }>(env, "SELECT color FROM color_picks WHERE kind='agent' AND key=?", name))?.color ?? agentColor(name);
}

async function colorView(env: Env) {
  const picks = await picksOf(env);
  const [maps, groups, people] = await Promise.all([
    colorMapsFrom(env, picks),
    q<{ name: string }>(env, "SELECT name FROM mention_groups ORDER BY name"),
    q<{ id: string; name: string; agent: string | null }>(env, "SELECT p.id, p.name, MIN(pa.agent) AS agent FROM people p LEFT JOIN person_agents pa ON pa.person_id = p.id GROUP BY p.id ORDER BY p.name"),
  ]);
  const item = (kind: ColorKind, key: string, name: string, dflt: string | null): ColorItem => ({ kind, key, name, color: pickIn(picks, kind, key), default: dflt });
  const items = [
    ...Object.keys(maps.colors).map((name) => item("agent", name, name, agentColor(name))),
    ...groups.map((g) => item("group", g.name, g.name, null)),
    ...people.map((p) => item("person", p.id, p.name, p.agent ? pickIn(picks, "agent", p.agent) ?? agentColor(p.agent) : null)),
  ];
  return { palette: PALETTE, items, ...maps };
}

/** Agent and group rename and delete move or drop the pick in the same batch as their own row. */
export const renameColorPick = (env: Env, kind: "agent" | "group", from: string, to: string) =>
  env.DB.prepare("UPDATE color_picks SET key=? WHERE kind=? AND key=?").bind(to, kind, from);
export const deleteColorPick = (env: Env, kind: ColorKind, key: string) =>
  env.DB.prepare("DELETE FROM color_picks WHERE kind=? AND key=?").bind(kind, key);

/**
 * /colors under /app/api (by "owner") and /v1 (by "Switchboard"). GET on [] answers the palette, the settings rows and
 * the maps the screens paint with; PUT {color} on [kind, key] picks a palette color, DELETE on [kind, key] goes back
 * to the default. Both answer the same view as GET.
 */
export async function colorsRoute(env: Env, by: "owner" | typeof OPS, method: string, rest: string[], body: () => Promise<any>): Promise<{ status: number; data: any } | null> {
  if (!rest.length) return method === "GET" ? { status: 200, data: await colorView(env) } : null;
  const [kind, key] = rest;
  if (rest.length !== 2 || !isKind(kind)) return null;
  if (method === "PUT") {
    const raw = String((await body()).color ?? "").toLowerCase();
    const color = PALETTE.find((c) => c.toLowerCase() === raw);
    if (!color) return { status: 400, data: { error: "bad_color" } };
    const s = SUBJECTS[kind];
    const r = await env.DB.prepare(`INSERT INTO color_picks(kind,key,color,updated,updated_by) SELECT ?, ${s.key}, ?, ?, ? FROM ${s.table} WHERE ${s.key}=? ` +
      "ON CONFLICT(kind,key) DO UPDATE SET color=excluded.color, updated=excluded.updated, updated_by=excluded.updated_by").bind(kind, color, Date.now(), by, key).run();
    if (!r.meta.changes) return { status: 404, data: { error: "not_found" } };
    await logEvent(env, "color", { action: "pick", kind, key, color, by });
  } else if (method === "DELETE") {
    const r = await deleteColorPick(env, kind, key).run();
    if (r.meta.changes) await logEvent(env, "color", { action: "reset", kind, key, by });
  } else return null;
  return { status: 200, data: await colorView(env) };
}
