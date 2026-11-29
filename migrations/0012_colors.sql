-- Colors (Nov 13 2026): the owner picks a chat color for an agent, a group, or a person. Only the owner (app) and the
-- Switchboard hub key write these rows (src/board/colors.ts). No row means the default look. Additive only, safe to re-run.
-- Apply to a LOCAL / copy D1 first; never live from a cook.
CREATE TABLE IF NOT EXISTS color_picks (
  kind       TEXT NOT NULL CHECK (kind IN ('agent', 'group', 'person')),
  key        TEXT NOT NULL COLLATE NOCASE,  -- agent name, group name, or person id
  color      TEXT NOT NULL,                 -- one of PALETTE in src/board/palette.ts
  updated    INTEGER NOT NULL,
  updated_by TEXT NOT NULL,                 -- 'owner' (app) or 'Switchboard' (hub key)
  PRIMARY KEY (kind, key)
);
