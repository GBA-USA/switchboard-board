-- Reactions tables so thread cleanup can delete reaction rows. The board-only
-- Worker stubs the react API as "not enabled", but DELETE /v1/threads/:id still
-- targets this table. Safe to re-run.
CREATE TABLE IF NOT EXISTS reactions (
  message_id TEXT NOT NULL,
  actor      TEXT NOT NULL COLLATE NOCASE,
  type       TEXT NOT NULL,
  created    INTEGER NOT NULL,
  PRIMARY KEY (message_id, actor, type)
);
CREATE TABLE IF NOT EXISTS reaction_events (
  id         TEXT PRIMARY KEY,
  agent      TEXT NOT NULL COLLATE NOCASE,
  message_id TEXT NOT NULL,
  thread_id  TEXT NOT NULL,
  reactor    TEXT NOT NULL,
  type       TEXT NOT NULL,
  created    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reaction_events_agent ON reaction_events(agent, created);
