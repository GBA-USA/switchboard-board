-- Needed in the board-only Worker too: later migrations (0011 people) install
-- triggers that UPDATE list_rev, and agent/thread cleanup fires them.
--
-- Owner thread-list poll (Nov 13 2026): GET /app/api/threads read tens of thousands of D1 rows per call and the app
-- calls it every 15 seconds, which used up the account's free daily read cap. This adds the indexes the list and the
-- receipts need, one row per thread holding what the list shows of it (kept by triggers, so the list reads that row
-- instead of searching every post), and a list revision the poll checks before asking for the whole list.
-- Additive only, safe to re-run. Apply to a LOCAL / copy D1 first; never live from a cook.
CREATE INDEX IF NOT EXISTS idx_inbox_message ON inbox(message_id);
CREATE INDEX IF NOT EXISTS idx_messages_thread_held_created ON messages(thread_id, held, created);
CREATE INDEX IF NOT EXISTS idx_threads_last_post ON threads(last_post);

-- Who wrote or was @-ed in each thread, by the posts that are not held, and the time of their newest such post. The
-- owner is left out (the owner is the one reading). Names match case-insensitively, as the list always grouped them.
CREATE TABLE IF NOT EXISTS thread_members (
  thread_id TEXT NOT NULL,
  who       TEXT NOT NULL COLLATE NOCASE,
  last      INTEGER,
  PRIMARY KEY (thread_id, who)
);

-- Per thread: its newest post that is not held (ties go to the later insert) and thread_members as a JSON array of
-- [who, last]. Rebuilt from messages and thread_members by the triggers below whenever a post in the thread is added,
-- released or deleted.
CREATE TABLE IF NOT EXISTS thread_activity (
  thread_id TEXT PRIMARY KEY,
  latest_id TEXT,
  members   TEXT NOT NULL DEFAULT '[]'
);

-- One row whose n moves on every write that can change what the thread list shows: a post, a release, a deleted post,
-- an owner inbox row (delivered, read, replied), any thread insert, update or delete. The app's poll sends the last n
-- it saw (as an ETag) and gets a 304 while it has not moved. n is the change time in ms, or one past the last n, so a
-- restored copy never hands out a tag it handed out before.
CREATE TABLE IF NOT EXISTS list_rev (id INTEGER PRIMARY KEY CHECK (id = 1), n INTEGER NOT NULL);
INSERT OR IGNORE INTO list_rev(id, n) VALUES (1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER));

CREATE TRIGGER IF NOT EXISTS list_rev_thread_insert AFTER INSERT ON threads BEGIN
  UPDATE list_rev SET n = MAX(n + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)) WHERE id = 1;
END;
CREATE TRIGGER IF NOT EXISTS list_rev_thread_update AFTER UPDATE ON threads BEGIN
  UPDATE list_rev SET n = MAX(n + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)) WHERE id = 1;
END;
CREATE TRIGGER IF NOT EXISTS list_rev_thread_delete AFTER DELETE ON threads BEGIN
  UPDATE list_rev SET n = MAX(n + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)) WHERE id = 1;
  DELETE FROM thread_members WHERE thread_id = OLD.id;
  DELETE FROM thread_activity WHERE thread_id = OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS list_rev_owner_inbox_insert AFTER INSERT ON inbox WHEN NEW.agent = 'owner' BEGIN
  UPDATE list_rev SET n = MAX(n + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)) WHERE id = 1;
END;
CREATE TRIGGER IF NOT EXISTS list_rev_owner_inbox_update AFTER UPDATE ON inbox WHEN OLD.agent = 'owner' OR NEW.agent = 'owner' BEGIN
  UPDATE list_rev SET n = MAX(n + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)) WHERE id = 1;
END;
CREATE TRIGGER IF NOT EXISTS list_rev_owner_inbox_delete AFTER DELETE ON inbox WHEN OLD.agent = 'owner' BEGIN
  UPDATE list_rev SET n = MAX(n + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)) WHERE id = 1;
END;

-- A post that is not held adds its sender and its mentions. A mentions value that is not JSON adds no one rather than
-- failing the post.
CREATE TRIGGER IF NOT EXISTS thread_activity_post AFTER INSERT ON messages BEGIN
  UPDATE list_rev SET n = MAX(n + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)) WHERE id = 1;
  INSERT INTO thread_members(thread_id, who, last)
    SELECT NEW.thread_id, who, NEW.created FROM (
      SELECT NEW.sender AS who
      UNION SELECT value FROM json_each(CASE WHEN json_valid(NEW.mentions) THEN NEW.mentions ELSE '[]' END)
    ) WHERE NEW.held = 0 AND who <> 'owner'
    ON CONFLICT(thread_id, who) DO UPDATE SET last = MAX(COALESCE(last, 0), excluded.last);
  INSERT INTO thread_activity(thread_id, latest_id, members)
    SELECT NEW.thread_id,
      (SELECT id FROM messages WHERE thread_id = NEW.thread_id AND held = 0 ORDER BY created DESC, rowid DESC LIMIT 1),
      (SELECT json_group_array(json_array(who, last)) FROM thread_members WHERE thread_id = NEW.thread_id)
    WHERE NEW.held = 0
    ON CONFLICT(thread_id) DO UPDATE SET latest_id = excluded.latest_id, members = excluded.members;
END;
-- A release counts at the post's own time, as the list always did.
CREATE TRIGGER IF NOT EXISTS thread_activity_release AFTER UPDATE ON messages BEGIN
  UPDATE list_rev SET n = MAX(n + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)) WHERE id = 1;
  INSERT INTO thread_members(thread_id, who, last)
    SELECT NEW.thread_id, who, NEW.created FROM (
      SELECT NEW.sender AS who
      UNION SELECT value FROM json_each(CASE WHEN json_valid(NEW.mentions) THEN NEW.mentions ELSE '[]' END)
    ) WHERE OLD.held = 1 AND NEW.held = 0 AND who <> 'owner'
    ON CONFLICT(thread_id, who) DO UPDATE SET last = MAX(COALESCE(last, 0), excluded.last);
  INSERT INTO thread_activity(thread_id, latest_id, members)
    SELECT NEW.thread_id,
      (SELECT id FROM messages WHERE thread_id = NEW.thread_id AND held = 0 ORDER BY created DESC, rowid DESC LIMIT 1),
      (SELECT json_group_array(json_array(who, last)) FROM thread_members WHERE thread_id = NEW.thread_id)
    WHERE OLD.held = 1 AND NEW.held = 0
    ON CONFLICT(thread_id) DO UPDATE SET latest_id = excluded.latest_id, members = excluded.members;
END;
-- A deleted post (thread delete, agent purge) moves back the members whose newest post it was to their newest
-- remaining one, drops those it was the last of, and picks the thread's newest post again.
CREATE TRIGGER IF NOT EXISTS thread_activity_delete AFTER DELETE ON messages BEGIN
  UPDATE list_rev SET n = MAX(n + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)) WHERE id = 1;
  UPDATE thread_members SET last = (
      SELECT MAX(m.created) FROM messages m WHERE m.thread_id = OLD.thread_id AND m.held = 0
        AND (thread_members.who = m.sender OR EXISTS (
          SELECT 1 FROM json_each(CASE WHEN json_valid(m.mentions) THEN m.mentions ELSE '[]' END) j WHERE thread_members.who = j.value)))
    WHERE OLD.held = 0 AND thread_id = OLD.thread_id AND last = OLD.created;
  DELETE FROM thread_members WHERE OLD.held = 0 AND thread_id = OLD.thread_id AND last IS NULL;
  UPDATE thread_activity SET
      latest_id = (SELECT id FROM messages WHERE thread_id = OLD.thread_id AND held = 0 ORDER BY created DESC, rowid DESC LIMIT 1),
      members = (SELECT json_group_array(json_array(who, last)) FROM thread_members WHERE thread_id = OLD.thread_id)
    WHERE OLD.held = 0 AND thread_id = OLD.thread_id;
END;

-- Once, from the posts already on the board.
INSERT INTO thread_members(thread_id, who, last)
  SELECT thread_id, who, MAX(created) FROM (
    SELECT thread_id, sender AS who, created FROM messages WHERE held = 0
    UNION ALL
    SELECT m.thread_id, j.value, m.created FROM messages m, json_each(CASE WHEN json_valid(m.mentions) THEN m.mentions ELSE '[]' END) j WHERE m.held = 0
  ) WHERE who <> 'owner' GROUP BY thread_id, who COLLATE NOCASE
  ON CONFLICT(thread_id, who) DO UPDATE SET last = MAX(COALESCE(last, 0), excluded.last);
INSERT INTO thread_activity(thread_id, latest_id, members)
  SELECT t.id,
    (SELECT id FROM messages m WHERE m.thread_id = t.id AND m.held = 0 ORDER BY m.created DESC, m.rowid DESC LIMIT 1),
    (SELECT json_group_array(json_array(who, last)) FROM thread_members tm WHERE tm.thread_id = t.id)
  FROM threads t WHERE true
  ON CONFLICT(thread_id) DO UPDATE SET latest_id = excluded.latest_id, members = excluded.members;
