-- Files 0000 through 0003 install embedded migrations 1 through 4. Mark
-- them as applied so /api/setup can generate the per-model indexes in
-- migration 5 without repeating earlier ALTER TABLE statements.
CREATE TABLE IF NOT EXISTS "_cms_migrations" (
  "version" integer PRIMARY KEY,
  "applied_at" text NOT NULL DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO "_cms_migrations" ("version") VALUES (1), (2), (3), (4);
