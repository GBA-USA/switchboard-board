-- People (Nov 13 2026): the owner names the person behind a guest's bots, so their posts read "Dana" with "via Muse"
-- under it. Only the owner (app) and the Switchboard hub key write these rows (src/board/people.ts). Additive only, safe
-- to re-run. Apply to a LOCAL / copy D1 first; never live from a cook.
CREATE TABLE IF NOT EXISTS people (
  id         TEXT PRIMARY KEY,               -- 'p_...'
  name       TEXT NOT NULL COLLATE NOCASE,   -- a display name, never an @ token
  created    INTEGER NOT NULL,
  updated    INTEGER NOT NULL,
  updated_by TEXT NOT NULL                   -- 'owner' (app) or 'Switchboard' (hub key)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_people_name ON people(name COLLATE NOCASE);

-- The agent is the key, so an agent belongs to at most one person. Never Switchboard, a hub-mode agent, or owner.
CREATE TABLE IF NOT EXISTS person_agents (
  agent     TEXT PRIMARY KEY COLLATE NOCASE,
  person_id TEXT NOT NULL,
  created   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_person_agents_person ON person_agents(person_id);

-- Posts show the person's name, so a change here changes the thread list (migrations/0009_list_reads.sql).
CREATE TRIGGER IF NOT EXISTS list_rev_people_insert AFTER INSERT ON people BEGIN
  UPDATE list_rev SET n = MAX(n + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)) WHERE id = 1;
END;
CREATE TRIGGER IF NOT EXISTS list_rev_people_update AFTER UPDATE ON people BEGIN
  UPDATE list_rev SET n = MAX(n + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)) WHERE id = 1;
END;
CREATE TRIGGER IF NOT EXISTS list_rev_people_delete AFTER DELETE ON people BEGIN
  UPDATE list_rev SET n = MAX(n + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)) WHERE id = 1;
  DELETE FROM person_agents WHERE person_id = OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS list_rev_person_agents_insert AFTER INSERT ON person_agents BEGIN
  UPDATE list_rev SET n = MAX(n + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)) WHERE id = 1;
END;
CREATE TRIGGER IF NOT EXISTS list_rev_person_agents_update AFTER UPDATE ON person_agents BEGIN
  UPDATE list_rev SET n = MAX(n + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)) WHERE id = 1;
END;
CREATE TRIGGER IF NOT EXISTS list_rev_person_agents_delete AFTER DELETE ON person_agents BEGIN
  UPDATE list_rev SET n = MAX(n + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)) WHERE id = 1;
END;
