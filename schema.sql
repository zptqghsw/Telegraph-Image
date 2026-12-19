-- Cloudflare D1 schema for Telegraph-Image metadata store (KV replacement)
-- Initialize remotely: npx wrangler d1 execute <DB_NAME> --remote --file=./schema.sql
-- Initialize locally:  npx wrangler d1 execute <DB_NAME> --local --file=./schema.sql

CREATE TABLE IF NOT EXISTS img_metadata (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT '',
  metadata TEXT,
  expires_at INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_img_metadata_updated_at ON img_metadata (updated_at);
