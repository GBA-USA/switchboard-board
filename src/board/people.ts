// People: the person behind a guest's bots. Single owner of the people and person_agents tables.
// Only the Switchboard hub key (/v1/people) reaches peopleRoute; the router checks that.
// An agent linked to a person is a guest bot; every other agent is one of the owner's bots.
import { type Env, config, logEvent, q, q1, rid } from "./db";
import { OWNER, OPS } from "./names";
import { deleteColorPick } from "./colors";
const DISPLAY_NAME = "Owner";

const MAX_PERSON_NAME = 40;
export type PersonRef = { id: string; name: string };
type Person = PersonRef & { agents: string[]; created: number; updated: number; updated_by: string };
/** Guest bots: lower-case agent name -> the person it belongs to. */
export type Guests = Map<string, PersonRef>;
type PersonError =
  | { code: "bad_name" | "owner_name" | "name_taken" | "not_found" }
  | { code: "agent_unknown" | "agent_forbidden" | "agent_taken"; names: string[] };
type Result = { ok: true; person: Person } | { ok: false; error: PersonError };

const STATUS: Record<PersonError["code"], number> = { bad_name: 400, owner_name: 400, agent_unknown: 400, agent_forbidden: 400, name_taken: 409, agent_taken: 409, not_found: 404 };
const lc = (s: string) => s.toLowerCase();
type Link = { name: string; mode: string; person_id: string | null };
const linksOf = (env: Env, names: string[]) =>
  q<Link>(env, `SELECT a.name, a.mode, pa.person_id FROM agents a LEFT JOIN person_agents pa ON pa.agent = a.name WHERE a.name IN (${names.map(() => "?").join(",")})`, ...names);

export async function listPeople(env: Env): Promise<Person[]> {
  const rows = await q<Omit<Person, "agents"> & { agent: string | null }>(env,
    "SELECT p.id, p.name, p.created, p.updated, p.updated_by, pa.agent FROM people p LEFT JOIN person_agents pa ON pa.person_id = p.id ORDER BY p.name, pa.agent");
  const byId = new Map<string, Person>();
  for (const { agent, ...p } of rows) {
    const person = byId.get(p.id) ?? byId.set(p.id, { ...p, agents: [] }).get(p.id)!;
    if (agent) person.agents.push(agent);
  }
  return [...byId.values()];
}
const getPerson = async (env: Env, id: string) => (await listPeople(env)).find((p) => p.id === id) ?? null;

/** Who posts as a guest. A link to a hub-mode agent does not count (an agent can be switched to hub after it was linked). */
export async function guestsOf(env: Env): Promise<Guests> {
  const rows = await q<{ agent: string; id: string; name: string }>(env,
    "SELECT a.name AS agent, p.id, p.name FROM person_agents pa JOIN people p ON p.id = pa.person_id JOIN agents a ON a.name = pa.agent WHERE a.mode <> 'hub'");
  return new Map(rows.map((r) => [lc(r.agent), { id: r.id, name: r.name }]));
}

/** True when the sender is one of the owner's bots and one of `others` is a guest bot, or the other way round. */
export async function crossesGuestLine(env: Env, sender: string, others: string[]): Promise<boolean> {
  if (!others.length || lc(sender) === OWNER || lc(sender) === lc(OPS)) return false;
  const rows = await linksOf(env, [sender, ...others]);
  const guest = new Map(rows.filter((r) => r.mode !== "hub" && lc(r.name) !== lc(OPS)).map((r) => [lc(r.name), !!r.person_id]));
  const mine = guest.get(lc(sender));
  return mine !== undefined && others.some((n) => { const g = guest.get(lc(n)); return g !== undefined && g !== mine; });
}

/** Agent rename and delete keep the links in the same batch as the agents row. */
export const renameAgentLink = (env: Env, from: string, to: string) => env.DB.prepare("UPDATE person_agents SET agent=? WHERE agent=?").bind(to, from);
export const deleteAgentLink = (env: Env, name: string) => env.DB.prepare("DELETE FROM person_agents WHERE agent=?").bind(name);

async function checkName(env: Env, raw: unknown, self?: string): Promise<{ ok: true; name: string } | { ok: false; error: PersonError }> {
  const name = String(raw ?? "").normalize("NFC").replace(/\s+/g, " ").trim();
  if (!name || [...name].length > MAX_PERSON_NAME || /\p{C}/u.test(name)) return { ok: false, error: { code: "bad_name" } };
  const ownerName = ((await config(env)).owner_name || "").trim() || DISPLAY_NAME;
  if (lc(name) === lc(ownerName)) return { ok: false, error: { code: "owner_name" } };
  const taken = (await q<{ id: string; name: string }>(env, "SELECT id, name FROM people")).some((p) => p.id !== self && lc(p.name) === lc(name));
  return taken ? { ok: false, error: { code: "name_taken" } } : { ok: true, name };
}

async function checkAgents(env: Env, wanted: string[], self?: string): Promise<{ ok: true; agents: string[] } | { ok: false; error: PersonError }> {
  if (!wanted.length) return { ok: true, agents: [] };
  const rows = await linksOf(env, wanted);
  const byLc = new Map(rows.map((r) => [lc(r.name), r]));
  const unknown: string[] = [], forbidden: string[] = [], taken: string[] = [], agents: string[] = [];
  for (const w of wanted) {
    const r = byLc.get(lc(w));
    if (lc(w) === OWNER || lc(w) === lc(OPS) || r?.mode === "hub") forbidden.push(w);
    else if (!r) unknown.push(w);
    else if (r.person_id && r.person_id !== self) taken.push(r.name);
    else agents.push(r.name);
  }
  if (forbidden.length) return { ok: false, error: { code: "agent_forbidden", names: forbidden } };
  if (unknown.length) return { ok: false, error: { code: "agent_unknown", names: unknown } };
  if (taken.length) return { ok: false, error: { code: "agent_taken", names: taken } };
  return { ok: true, agents };
}

const namesOf = (v: unknown): string[] => {
  if (!Array.isArray(v)) return [];
  const isString = (x: unknown): x is string => typeof x === "string";
  return [...new Set(v.filter(isString).map((x) => x.trim()).filter(Boolean))];
};

/** A lost race on a unique key (two saves at once) answers like the check it slipped past. */
async function write(env: Env, stmts: D1PreparedStatement[], agents: string[]): Promise<PersonError | null> {
  try { await env.DB.batch(stmts); return null; } catch (e) {
    const m = String((e as Error)?.message || e);
    if (/UNIQUE constraint failed: people\.name/.test(m)) return { code: "name_taken" };
    if (/UNIQUE constraint failed: person_agents\.agent/.test(m)) return { code: "agent_taken", names: agents };
    throw e;
  }
}

async function createPerson(env: Env, by: string, b: { name?: unknown; agents?: unknown }): Promise<Result> {
  const n = await checkName(env, b.name); if (!n.ok) return n;
  const a = await checkAgents(env, namesOf(b.agents)); if (!a.ok) return a;
  const id = rid("p_"), now = Date.now();
  const err = await write(env, [
    env.DB.prepare("INSERT INTO people(id,name,created,updated,updated_by) VALUES (?,?,?,?,?)").bind(id, n.name, now, now, by),
    ...a.agents.map((agent) => env.DB.prepare("INSERT INTO person_agents(agent,person_id,created) VALUES (?,?,?)").bind(agent, id, now)),
  ], a.agents);
  if (err) return { ok: false, error: err };
  await logEvent(env, "person", { action: "create", id, name: n.name, agents: a.agents, by });
  return { ok: true, person: { id, name: n.name, agents: a.agents, created: now, updated: now, updated_by: by } };
}

async function renamePerson(env: Env, by: string, p: Person, raw: unknown): Promise<Result> {
  const n = await checkName(env, raw, p.id); if (!n.ok) return n;
  const err = await write(env, [env.DB.prepare("UPDATE people SET name=?, updated=?, updated_by=? WHERE id=?").bind(n.name, Date.now(), by, p.id)], []);
  if (err) return { ok: false, error: err };
  await logEvent(env, "person", { action: "rename", id: p.id, name: n.name, from: p.name, by });
  return { ok: true, person: (await getPerson(env, p.id))! };
}

async function linkAgent(env: Env, by: string, p: Person, raw: unknown): Promise<Result> {
  const a = await checkAgents(env, namesOf([raw]), p.id); if (!a.ok) return a;
  if (!a.agents.length) return { ok: false, error: { code: "agent_unknown", names: [] } };
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO person_agents(agent,person_id,created) VALUES (?,?,?) ON CONFLICT(agent) DO NOTHING").bind(a.agents[0], p.id, now),
    env.DB.prepare("UPDATE people SET updated=?, updated_by=? WHERE id=?").bind(now, by, p.id),
  ]);
  if ((await q1<{ person_id: string }>(env, "SELECT person_id FROM person_agents WHERE agent=?", a.agents[0]))?.person_id !== p.id) return { ok: false, error: { code: "agent_taken", names: a.agents } };
  await logEvent(env, "person", { action: "link", id: p.id, agent: a.agents[0], by });
  return { ok: true, person: (await getPerson(env, p.id))! };
}

async function unlinkAgent(env: Env, by: string, p: Person, agent: string): Promise<Result> {
  const r = await env.DB.batch([
    env.DB.prepare("DELETE FROM person_agents WHERE agent=? AND person_id=?").bind(agent, p.id),
    env.DB.prepare("UPDATE people SET updated=?, updated_by=? WHERE id=?").bind(Date.now(), by, p.id),
  ]);
  if (r[0].meta.changes) await logEvent(env, "person", { action: "unlink", id: p.id, agent, by });
  return { ok: true, person: (await getPerson(env, p.id))! };
}

async function deletePerson(env: Env, by: string, p: Person): Promise<boolean> {
  const [r] = await env.DB.batch([env.DB.prepare("DELETE FROM people WHERE id=?").bind(p.id), deleteColorPick(env, "person", p.id)]); // the delete trigger drops its links
  if (r.meta.changes) await logEvent(env, "person", { action: "delete", id: p.id, name: p.name, by });
  return !!r.meta.changes;
}

const answer = (r: Result, ok = 200) => (r.ok ? { status: ok, data: r.person } : { status: STATUS[r.error.code], data: { error: r.error.code, ...r.error } });

/**
 * /people under /app/api (by "owner") and /v1 (by "Switchboard"). `rest` is the path after "people":
 * GET and POST {name, agents} on [], GET, PATCH {name} and DELETE on [id], POST {agent} on [id, "agents"],
 * DELETE on [id, "agents", name].
 */
export async function peopleRoute(env: Env, by: "owner" | typeof OPS, method: string, rest: string[], rawBody: () => Promise<any>): Promise<{ status: number; data: any } | null> {
  const body = async () => {
    const parsed = await rawBody();
    return (parsed !== null && !Array.isArray(parsed) && typeof parsed === "object") ? parsed : {};
  };
  if (!rest.length) {
    if (method === "GET") return { status: 200, data: { people: await listPeople(env) } };
    if (method === "POST") return answer(await createPerson(env, by, await body()), 201);
    return null;
  }
  const p = await getPerson(env, rest[0]);
  if (!p) return { status: 404, data: { error: "not_found", code: "not_found" } };
  if (rest.length === 1) {
    if (method === "GET") return { status: 200, data: p };
    if (method === "PATCH") return answer(await renamePerson(env, by, p, (await body()).name));
    if (method === "DELETE") return { status: 200, data: { deleted: await deletePerson(env, by, p) } };
  }
  if (rest[1] === "agents" && rest.length === 2 && method === "POST") return answer(await linkAgent(env, by, p, (await body()).agent));
  if (rest[1] === "agents" && rest.length === 3 && method === "DELETE") return answer(await unlinkAgent(env, by, p, rest[2]));
  return null;
}
