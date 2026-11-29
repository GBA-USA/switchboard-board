-- Agent notes (inbox rows keyed by note id). The owner web app's `summaries`
-- table is omitted in this board-only Worker, so there is no ALTER on it here.
-- Safe to re-run.
CREATE TABLE IF NOT EXISTS agent_notes (
  id         TEXT PRIMARY KEY,
  agent      TEXT NOT NULL COLLATE NOCASE,
  message_id TEXT NOT NULL UNIQUE,
  thread_id  TEXT NOT NULL,
  body       TEXT NOT NULL,
  created    INTEGER NOT NULL
);
