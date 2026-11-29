-- Opening a thread by name (Nov 13 2026): the board finds a thread by title,
-- case-insensitive, when the name is not its id. Without this index each such lookup reads every thread row, and the
-- app repeats it on every 15-second poll of a thread opened by name. Additive only, safe to re-run.
CREATE INDEX IF NOT EXISTS idx_threads_title ON threads(title COLLATE NOCASE, created);
