import { isEmptyBinding } from './http.js';

const TABLE_NAME = 'img_metadata';
const CREATE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS ${TABLE_NAME} (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT '',
  metadata TEXT,
  expires_at INTEGER,
  updated_at INTEGER NOT NULL
)`;
const CREATE_INDEX_SQL = `CREATE INDEX IF NOT EXISTS idx_${TABLE_NAME}_updated_at ON ${TABLE_NAME} (updated_at)`;

// Cache wrapped D1 adapters per binding instance so repeated calls share state.
const d1AdapterCache = new WeakMap();

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

function isMissingTableError(error) {
  return /no such table/i.test(String(error?.message || error || ''));
}

function parseMetadata(raw) {
  if (raw === null || raw === undefined || raw === '') {
    return null;
  }

  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function ensureTable(db) {
  const statements = [
    db.prepare(CREATE_TABLE_SQL),
    db.prepare(CREATE_INDEX_SQL),
  ];

  if (typeof db.batch === 'function') {
    await db.batch(statements);
    return;
  }

  for (const statement of statements) {
    await statement.run();
  }
}

export function createD1MetadataAdapter(db) {
  async function withTableRetry(operation) {
    try {
      return await operation();
    } catch (error) {
      if (!isMissingTableError(error)) {
        throw error;
      }

      await ensureTable(db);
      return operation();
    }
  }

  return {
    type: 'd1',

    async getWithMetadata(key) {
      const row = await withTableRetry(() =>
        db.prepare(`SELECT value, metadata, expires_at FROM ${TABLE_NAME} WHERE key = ?`)
          .bind(key)
          .first()
      );

      if (!row) {
        return { value: null, metadata: null };
      }

      if (row.expires_at !== null && row.expires_at !== undefined && row.expires_at <= nowSeconds()) {
        return { value: null, metadata: null };
      }

      return {
        value: row.value ?? '',
        metadata: parseMetadata(row.metadata),
      };
    },

    async put(key, value, options = {}) {
      const nowMs = Date.now();
      const ttl = options?.expirationTtl;
      const expiresAt = Number.isFinite(ttl) && ttl > 0
        ? Math.floor(nowMs / 1000) + Math.floor(ttl)
        : null;
      const serializedValue = value === undefined || value === null ? '' : String(value);
      const serializedMetadata = options?.metadata === undefined || options?.metadata === null
        ? null
        : JSON.stringify(options.metadata);

      await withTableRetry(() =>
        db.prepare(
          `INSERT INTO ${TABLE_NAME} (key, value, metadata, expires_at, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET
             value = excluded.value,
             metadata = excluded.metadata,
             expires_at = excluded.expires_at,
             updated_at = excluded.updated_at`
        )
          .bind(key, serializedValue, serializedMetadata, expiresAt, nowMs)
          .run()
      );
    },

    async delete(key) {
      await withTableRetry(() =>
        db.prepare(`DELETE FROM ${TABLE_NAME} WHERE key = ?`)
          .bind(key)
          .run()
      );
    },

    async list(options = {}) {
      const rawLimit = options?.limit;
      const pageSize = Math.min(1000, Math.max(1, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 1000));
      const prefix = options?.prefix || '';
      const cursor = options?.cursor || '';
      const conditions = ['(expires_at IS NULL OR expires_at > ?)'];
      const bindings = [nowSeconds()];

      if (prefix) {
        // substr() guarantees exact case-sensitive prefix matching without LIKE wildcard issues.
        conditions.push('substr(key, 1, ?) = ?');
        bindings.push(prefix.length, prefix);
      }

      if (cursor) {
        conditions.push('key > ?');
        bindings.push(cursor);
      }

      bindings.push(pageSize + 1);

      const result = await withTableRetry(() =>
        db.prepare(
          `SELECT key, metadata FROM ${TABLE_NAME}
           WHERE ${conditions.join(' AND ')}
           ORDER BY key ASC
           LIMIT ?`
        )
          .bind(...bindings)
          .all()
      );

      const rows = Array.isArray(result?.results) ? result.results : [];
      const hasMore = rows.length > pageSize;
      const pageRows = hasMore ? rows.slice(0, pageSize) : rows;
      const keys = pageRows.map(row => ({
        name: row.key,
        metadata: parseMetadata(row.metadata),
      }));

      return hasMore
        ? { keys, list_complete: false, cursor: pageRows[pageRows.length - 1].key }
        : { keys, list_complete: true };
    },
  };
}

function getCachedD1Adapter(db) {
  if (typeof db === 'object' && db !== null) {
    if (!d1AdapterCache.has(db)) {
      d1AdapterCache.set(db, createD1MetadataAdapter(db));
    }
    return d1AdapterCache.get(db);
  }

  return createD1MetadataAdapter(db);
}

export function resolveMetadataStoreConfig(env = {}) {
  const hasD1 = !isEmptyBinding(env.img_d1);
  const hasKV = !isEmptyBinding(env.img_url);
  const explicit = String(env.METADATA_STORE || '').trim().toLowerCase();

  if (explicit === 'd1') {
    return hasD1
      ? { mode: 'd1', state: 'ok', store: getCachedD1Adapter(env.img_d1) }
      : { mode: 'd1', state: 'missing-d1-binding', store: null };
  }

  if (explicit === 'kv') {
    return hasKV
      ? { mode: 'kv', state: 'ok', store: env.img_url }
      : { mode: 'kv', state: 'missing-kv-binding', store: null };
  }

  if (explicit === 'none') {
    return { mode: 'none', state: 'unbound', store: null };
  }

  if (explicit) {
    return { mode: explicit, state: 'unknown-store', store: null };
  }

  if (hasD1) {
    return { mode: 'd1', state: 'ok', store: getCachedD1Adapter(env.img_d1) };
  }

  if (hasKV) {
    return { mode: 'kv', state: 'ok', store: env.img_url };
  }

  return { mode: 'none', state: 'unbound', store: null };
}

export function getMetadataStore(env) {
  return resolveMetadataStoreConfig(env).store;
}

export function hasMetadataStore(env) {
  return Boolean(getMetadataStore(env));
}
