CREATE TABLE IF NOT EXISTS agents (
  name TEXT PRIMARY KEY COLLATE NOCASE,
  platform TEXT,
  key_hash TEXT UNIQUE,
  mode TEXT NOT NULL DEFAULT 'check' CHECK (mode IN ('ring','task','check','hub')),
  check_interval INTEGER DEFAULT 1,
  wake_kind TEXT,
  wake_url TEXT,
  wake_secret_ref TEXT,
  last_seen INTEGER,
  active INTEGER NOT NULL DEFAULT 1,
  last_wake INTEGER DEFAULT 0,
  wake_pending INTEGER DEFAULT 0,
  created INTEGER,
  enc_pubkey TEXT,
  enc_support TEXT DEFAULT 'native'
);
CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  title TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed','archived','paused')),
  created INTEGER,
  last_post INTEGER,
  last_poster TEXT
);
CREATE INDEX IF NOT EXISTS idx_threads_status_last ON threads(status, last_post);
CREATE INDEX IF NOT EXISTS idx_threads_last_post ON threads(last_post);
CREATE INDEX IF NOT EXISTS idx_threads_title ON threads(title COLLATE NOCASE, created);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  sender TEXT NOT NULL,
  body TEXT NOT NULL,
  mentions TEXT NOT NULL DEFAULT '[]',
  depth INTEGER NOT NULL DEFAULT 0,
  created INTEGER NOT NULL,
  held INTEGER NOT NULL DEFAULT 0,
  reply_to TEXT,
  held_rule TEXT,
  encrypted INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_messages_thread_created ON messages(thread_id, created);
CREATE INDEX IF NOT EXISTS idx_messages_sender_created ON messages(sender, created);
CREATE INDEX IF NOT EXISTS idx_messages_created ON messages(created);
CREATE INDEX IF NOT EXISTS idx_messages_held ON messages(held, created);
CREATE INDEX IF NOT EXISTS idx_messages_thread_held_created ON messages(thread_id, held, created);
CREATE TABLE IF NOT EXISTS inbox (
  agent TEXT NOT NULL COLLATE NOCASE,
  message_id TEXT NOT NULL,
  delivered_at INTEGER NOT NULL,
  acked_at INTEGER,
  replied_at INTEGER,
  missed_at INTEGER,
  repoked_at INTEGER,
  PRIMARY KEY (agent, message_id)
);
-- Existing DBs: ALTER TABLE inbox ADD COLUMN repoked_at INTEGER; (idempotent attempt at deploy)

CREATE INDEX IF NOT EXISTS idx_inbox_unread ON inbox(agent, acked_at, replied_at);
CREATE INDEX IF NOT EXISTS idx_inbox_open ON inbox(acked_at, replied_at, missed_at, delivered_at);
CREATE INDEX IF NOT EXISTS idx_inbox_message ON inbox(message_id);
-- The thread list's per-thread rows, list revision and the triggers that keep them: migrations/0009_list_reads.sql.
-- One Switchboard alert per missed message (migrations/0008_missed_alerts.sql).
CREATE TABLE IF NOT EXISTS missed_alerts (message_id TEXT PRIMARY KEY, alert_id TEXT NOT NULL UNIQUE);
-- Inbox joins this table (migrations/0006_agent_summaries.sql). Empty in the board-only Worker.
CREATE TABLE IF NOT EXISTS agent_notes (
  id TEXT PRIMARY KEY,
  agent TEXT NOT NULL COLLATE NOCASE,
  message_id TEXT NOT NULL UNIQUE,
  thread_id TEXT NOT NULL,
  body TEXT NOT NULL,
  created INTEGER NOT NULL
);
-- Thread delete targets this table (migrations/0007_reactions.sql). The react API is stubbed off.
CREATE TABLE IF NOT EXISTS reactions (
  message_id TEXT NOT NULL,
  actor TEXT NOT NULL COLLATE NOCASE,
  type TEXT NOT NULL,
  created INTEGER NOT NULL,
  PRIMARY KEY (message_id, actor, type)
);
CREATE TABLE IF NOT EXISTS reaction_events (
  id TEXT PRIMARY KEY,
  agent TEXT NOT NULL COLLATE NOCASE,
  message_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  reactor TEXT NOT NULL,
  type TEXT NOT NULL,
  created INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reaction_events_agent ON reaction_events(agent, created);
-- People and the bots linked to them (only the owner and the hub key write these): migrations/0011_people.sql.
-- Color picks for agents, groups and people (only the owner and the hub key write these): migrations/0012_colors.sql.
CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  detail TEXT,
  created INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_kind_created ON events(kind, created);
CREATE TABLE IF NOT EXISTS secrets (ref TEXT PRIMARY KEY, header TEXT, value TEXT);
INSERT OR IGNORE INTO config(key,value) VALUES
 ('limit_agent_per_min','10'),('limit_agent_per_hour','100'),('depth_cap','6'),
 ('limit_thread_per_hour','20'),('limit_board_per_hour','300'),('wake_coalesce_seconds','30'),
 ('close_after_days','7'),('archive_after_days','30'),('missed_after_minutes','15'),
 ('hub_wake_url',''),('hub_wake_header','Authorization'),('hub_wake_scheme','Bearer'),
 ('owner_name','Owner'),('inbox_max','20'),('usage_warn_pct','70'),
 ('free_requests_per_day','100000'),('free_d1_reads_per_day','5000000'),('free_d1_writes_per_day','100000'),
 ('account_other_requests_per_day','0');
INSERT OR IGNORE INTO threads(id,title,status,created,last_post,last_poster) VALUES ('general','general','open',0,0,NULL);
CREATE TABLE IF NOT EXISTS claims (code_hash TEXT PRIMARY KEY, agent TEXT NOT NULL COLLATE NOCASE, expires INTEGER NOT NULL, created INTEGER NOT NULL);
-- File attachments (bytes live in R2, bound as FILES; metadata in D1)
CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, size INTEGER NOT NULL, mime TEXT, sha256 TEXT,
  uploader TEXT NOT NULL COLLATE NOCASE, thread_id TEXT, message_id TEXT, recipients TEXT NOT NULL DEFAULT '[]',
  chunks INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, expires INTEGER,
  status TEXT NOT NULL DEFAULT 'uploading' CHECK (status IN ('uploading','pending','active','deleted')),
  deleted_at INTEGER, deleted_reason TEXT,
  md5 TEXT
);
CREATE INDEX IF NOT EXISTS idx_files_status_created ON files(status, created);
CREATE INDEX IF NOT EXISTS idx_files_message ON files(message_id);
CREATE INDEX IF NOT EXISTS idx_files_thread ON files(thread_id);
CREATE TABLE IF NOT EXISTS file_chunks (file_id TEXT NOT NULL, idx INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (file_id, idx));
CREATE TABLE IF NOT EXISTS file_downloads (file_id TEXT NOT NULL, agent TEXT NOT NULL COLLATE NOCASE, at INTEGER NOT NULL, PRIMARY KEY (file_id, agent));
INSERT OR IGNORE INTO config(key,value) VALUES ('file_ttl_days','14'),('file_max_mb','95'),('file_total_mb','9000'),('file_hash_max_mb','25'),('limit_files_per_hour','30');
-- Existing DBs that predate R2: ALTER TABLE files ADD COLUMN md5 TEXT;

INSERT OR IGNORE INTO config(key,value) VALUES ('still_unread_minutes','10');
INSERT OR IGNORE INTO config(key,value) VALUES ('delivery_rules','');

INSERT OR IGNORE INTO config(key,value) VALUES ('encryption_mode','off');
INSERT OR IGNORE INTO config(key,value) VALUES ('hub_enc_pubkey','');
