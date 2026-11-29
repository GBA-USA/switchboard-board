-- Slice 1 schema patch. Additive only.
-- Apply to a LOCAL / copy D1 first; never live from a cook. Ops applies it live before the slice 1 cut:
--   npx wrangler d1 migrations apply switchboard --remote        (tracks in d1_migrations), or
--   npx wrangler d1 execute switchboard --remote --file=migrations/0001_slice1.sql
-- Every statement is safe to re-run except ALTER TABLE, which the deploy step must try once and ignore
-- "duplicate column" (same pattern the board already uses for inbox.repoked_at and files.md5).

-- 1) Named groups. One owner of group state: src/board/groups.ts.
CREATE TABLE IF NOT EXISTS mention_groups (
  name       TEXT PRIMARY KEY COLLATE NOCASE,  -- passes NAME_RE; never an agent, reserved word, or owner_name
  members    TEXT NOT NULL DEFAULT '[]',       -- JSON array of agent names; never Switchboard, hub-mode agents, or owner
  created    INTEGER NOT NULL,
  updated    INTEGER NOT NULL,
  updated_by TEXT NOT NULL                     -- 'owner' (the owner) or 'Switchboard' (hub key)
);

-- 2) Where a post came from. NULL = old behavior (agent key, or hub key directly).
--    'app' = the owner through a signed-in session. 'tester:<AgentName>' = a tester session posting as owner.
ALTER TABLE messages ADD COLUMN origin TEXT;

-- 3) Tester grants: link -> session lifecycle in ONE row (minted -> redeemed -> expired | revoked).
--    Only hashes are stored. The raw link code and raw session id never touch D1, logs, or events.
CREATE TABLE IF NOT EXISTS tester_grants (
  id              TEXT PRIMARY KEY,               -- 'tg_...' (safe to show / audit)
  tester          TEXT NOT NULL COLLATE NOCASE,   -- existing agent name, e.g. Hermes
  link_hash       TEXT NOT NULL UNIQUE,           -- sha256(one-time link code)
  link_expires    INTEGER NOT NULL,               -- default now + 15 min
  session_hash    TEXT UNIQUE,                    -- sha256(cookie session id), set at redeem
  session_expires INTEGER,                        -- default redeem + 2 h, hard cap 8 h
  session_minutes INTEGER,                        -- per-grant session length chosen at mint (NULL = config tester_session_minutes)
  access_email    TEXT,                         -- Access identity that redeemed it; session is bound to it
  minted_by       TEXT NOT NULL,                  -- 'owner' | 'Switchboard'
  created         INTEGER NOT NULL,
  redeemed_at     INTEGER,
  revoked_at      INTEGER,
  revoked_by      TEXT,
  allow_admin     INTEGER NOT NULL DEFAULT 0      -- explicit opt-in only (held release / group admin)
);
CREATE INDEX IF NOT EXISTS idx_tester_grants_tester ON tester_grants(tester, created);

-- 4) Config (non-secret). Access JWT verification + owner identity + tester defaults.
INSERT OR IGNORE INTO config(key,value) VALUES
  ('access_team_domain',''),        -- optional; unused in the board-only Worker
  ('access_aud',''),                -- optional; unused in the board-only Worker
  ('owner_emails',''),              -- comma list; Access identities that are the owner
  ('tester_emails',''),             -- comma list; Access identities allowed to redeem tester links
  ('tester_link_minutes','15'),
  ('tester_session_minutes','120'),
  ('tester_thread','app-qa'),
  ('tester_can_broadcast','0');     -- testers may not @all / @group by default

-- Owner inbox needs NO new table: rows are inbox(agent='owner', message_id, ...).
-- 'owner' can never be an agent (RESERVED), so: no wake (no agents row), hourly missed-@ skips it
-- (its query JOINs agents), daily report never counts it, and no agent key can read it.
