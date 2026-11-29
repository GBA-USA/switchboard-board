-- Agent-authored summaries belong to the owner web app, which this board-only
-- Worker omits. There is no `summaries` table here, so this migration is a no-op.
-- The file is kept so "apply every file in migrations/ in order" still works.
-- If you later add the owner app and its `summaries` table, add a `source TEXT`
-- column (existing full-Worker DBs already have it).
SELECT 1;
