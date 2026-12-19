const assert = require('assert');
const { createMockKV, installFetchMock, makeContext, muteConsole } = require('./helpers');

// In-memory mock implementing the subset of Cloudflare D1 API used by metadata-store.js.
function createMockD1({ missingTableInitially = false } = {}) {
  const rows = new Map();
  let tableReady = !missingTableInitially;
  const stats = { batchCalls: 0, queries: [] };

  function checkTable() {
    if (!tableReady) {
      throw new Error('D1_ERROR: no such table: img_metadata');
    }
  }

  function makeStatement(sql, params = []) {
    const normalized = sql.replace(/\s+/g, ' ').trim();

    return {
      sql: normalized,
      params,
      bind(...nextParams) {
        return makeStatement(sql, nextParams);
      },
      async first() {
        stats.queries.push({ sql: normalized, params });
        if (normalized.startsWith('SELECT value, metadata, expires_at FROM img_metadata WHERE key = ?')) {
          checkTable();
          const row = rows.get(params[0]);
          return row ? { value: row.value, metadata: row.metadata, expires_at: row.expires_at } : null;
        }
        throw new Error(`Unsupported first() SQL: ${normalized}`);
      },
      async run() {
        stats.queries.push({ sql: normalized, params });
        if (normalized.startsWith('CREATE TABLE IF NOT EXISTS img_metadata')) {
          tableReady = true;
          return { success: true };
        }
        if (normalized.startsWith('CREATE INDEX IF NOT EXISTS idx_img_metadata_updated_at')) {
          return { success: true };
        }
        if (normalized.startsWith('INSERT INTO img_metadata')) {
          checkTable();
          const [key, value, metadata, expires_at, updated_at] = params;
          rows.set(key, { key, value, metadata, expires_at, updated_at });
          return { success: true };
        }
        if (normalized.startsWith('DELETE FROM img_metadata WHERE key = ?')) {
          checkTable();
          rows.delete(params[0]);
          return { success: true };
        }
        throw new Error(`Unsupported run() SQL: ${normalized}`);
      },
      async all() {
        stats.queries.push({ sql: normalized, params });
        if (normalized.startsWith('SELECT key, metadata FROM img_metadata')) {
          checkTable();
          let cursorIdx = 0;
          const now = params[cursorIdx++];
          const hasPrefix = normalized.includes('substr(key, 1, ?) = ?');
          const prefixLen = hasPrefix ? params[cursorIdx++] : 0;
          const prefix = hasPrefix ? params[cursorIdx++] : '';
          const hasCursor = normalized.includes('key > ?');
          const afterKey = hasCursor ? params[cursorIdx++] : '';
          const limit = params[cursorIdx++];

          const matched = Array.from(rows.values())
            .filter(row => row.expires_at === null || row.expires_at === undefined || row.expires_at > now)
            .filter(row => !hasPrefix || row.key.slice(0, prefixLen) === prefix)
            .filter(row => !hasCursor || row.key > afterKey)
            .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
            .slice(0, limit)
            .map(row => ({ key: row.key, metadata: row.metadata }));

          return { success: true, results: matched };
        }
        throw new Error(`Unsupported all() SQL: ${normalized}`);
      },
    };
  }

  return {
    rows,
    stats,
    prepare(sql) {
      return makeStatement(sql);
    },
    async batch(statements) {
      stats.batchCalls++;
      const results = [];
      for (const stmt of statements) {
        results.push(await stmt.run());
      }
      return results;
    },
  };
}

describe('metadata store (D1 and KV)', function () {
  let restoreConsole;
  let fetchMock;

  beforeEach(function () {
    restoreConsole = muteConsole();
  });

  afterEach(function () {
    if (fetchMock) {
      fetchMock.restore();
      fetchMock = null;
    }
    restoreConsole();
  });

  it('selects D1 or KV automatically and respects METADATA_STORE override', async function () {
    const { resolveMetadataStoreConfig } = await import('../functions/utils/metadata-store.js');
    const img_url = createMockKV();
    const img_d1 = createMockD1();

    assert.strictEqual(resolveMetadataStoreConfig({}).state, 'unbound');
    assert.strictEqual(resolveMetadataStoreConfig({ img_url }).mode, 'kv');
    assert.strictEqual(resolveMetadataStoreConfig({ img_d1 }).mode, 'd1');
    assert.strictEqual(resolveMetadataStoreConfig({ img_url, img_d1 }).mode, 'd1');
    assert.strictEqual(resolveMetadataStoreConfig({ img_url, img_d1, METADATA_STORE: 'kv' }).mode, 'kv');
    assert.strictEqual(resolveMetadataStoreConfig({ img_url, METADATA_STORE: 'd1' }).state, 'missing-d1-binding');
    assert.strictEqual(resolveMetadataStoreConfig({ img_d1, METADATA_STORE: 'kv' }).state, 'missing-kv-binding');
    assert.strictEqual(resolveMetadataStoreConfig({ METADATA_STORE: 'none', img_url, img_d1 }).state, 'unbound');
    assert.strictEqual(resolveMetadataStoreConfig({ METADATA_STORE: 'invalid' }).state, 'unknown-store');
  });

  it('auto-creates the D1 table on missing-table errors and retries once', async function () {
    const { createD1MetadataAdapter } = await import('../functions/utils/metadata-store.js');
    const db = createMockD1({ missingTableInitially: true });
    const store = createD1MetadataAdapter(db);

    await store.put('cat.png', '', { metadata: { ListType: 'None', fileName: 'cat.png' } });
    assert.strictEqual(db.stats.batchCalls, 1);

    const record = await store.getWithMetadata('cat.png');
    assert.strictEqual(record.value, '');
    assert.deepStrictEqual(record.metadata, { ListType: 'None', fileName: 'cat.png' });

    await store.delete('cat.png');
    const missing = await store.getWithMetadata('cat.png');
    assert.deepStrictEqual(missing, { value: null, metadata: null });
  });

  it('respects expirationTtl in getWithMetadata and list', async function () {
    const { createD1MetadataAdapter } = await import('../functions/utils/metadata-store.js');
    const db = createMockD1();
    const store = createD1MetadataAdapter(db);

    await store.put('moderation:expired', '[]', { expirationTtl: 60 });
    await store.put('moderation:fresh', '["m1"]', { expirationTtl: 3600 });

    // Force first record past expiration
    db.rows.get('moderation:expired').expires_at = Math.floor(Date.now() / 1000) - 5;

    assert.deepStrictEqual(await store.getWithMetadata('moderation:expired'), { value: null, metadata: null });
    assert.strictEqual((await store.getWithMetadata('moderation:fresh')).value, '["m1"]');

    const listed = await store.list();
    assert.deepStrictEqual(listed.keys.map(k => k.name), ['moderation:fresh']);
  });

  it('supports case-sensitive prefix filtering and keyset cursor pagination', async function () {
    const { createD1MetadataAdapter } = await import('../functions/utils/metadata-store.js');
    const db = createMockD1();
    const store = createD1MetadataAdapter(db);

    await store.put('Avatar_1.png', '', { metadata: { fileName: 'a1' } });
    await store.put('Avatar_2.png', '', { metadata: { fileName: 'a2' } });
    await store.put('AvatarX3.png', '', { metadata: { fileName: 'ax' } });
    await store.put('avatar_4.png', '', { metadata: { fileName: 'lower' } });

    const prefixed = await store.list({ prefix: 'Avatar_' });
    assert.deepStrictEqual(prefixed.keys.map(k => k.name), ['Avatar_1.png', 'Avatar_2.png']);

    const page1 = await store.list({ limit: 2 });
    assert.deepStrictEqual(page1.keys.map(k => k.name), ['AvatarX3.png', 'Avatar_1.png']);
    assert.strictEqual(page1.list_complete, false);
    assert.strictEqual(page1.cursor, 'Avatar_1.png');

    const page2 = await store.list({ limit: 2, cursor: page1.cursor });
    assert.deepStrictEqual(page2.keys.map(k => k.name), ['Avatar_2.png', 'avatar_4.png']);
    assert.strictEqual(page2.list_complete, true);
    assert.strictEqual(page2.cursor, undefined);
  });

  it('runs upload, short links, file proxy, and manage APIs end-to-end on D1', async function () {
    const worker = (await import('../src/worker.js')).default;
    const img_d1 = createMockD1();
    const env = {
      img_d1,
      TG_Bot_Token: 'bot-token',
      TG_Chat_ID: '-100123',
      ENABLE_SHORT_URLS: 'true',
      BASIC_USER: 'admin',
      BASIC_PASS: 'secret',
      disable_telemetry: 'true',
    };

    fetchMock = installFetchMock(async (input) => {
      const url = String(input);
      if (url.includes('/sendPhoto')) {
        return Response.json({
          ok: true,
          result: { photo: [{ file_id: 'd1-file-id-123456789012345678901234567890', file_size: 100 }] },
        });
      }
      if (url.includes('/getFile')) {
        return Response.json({ ok: true, result: { file_path: 'photos/d1.png' } });
      }
      return new Response('d1-image-bytes', { status: 200, headers: { 'Content-Type': 'image/png' } });
    });

    const formData = new FormData();
    formData.append('file', new File(['d1-image-bytes'], 'd1.png', { type: 'image/png' }));

    const uploadRes = await worker.fetch(new Request('https://example.com/upload', { method: 'POST', body: formData }), env);
    assert.strictEqual(uploadRes.status, 200);
    const [{ src }] = JSON.parse(await uploadRes.text());
    assert.ok(/^\/file\/[A-Za-z0-9]{6}$/.test(src), `expected short url, got ${src}`);

    const fileRes = await worker.fetch(new Request(`https://example.com${src}`), env);
    assert.strictEqual(fileRes.status, 200);
    assert.strictEqual(await fileRes.text(), 'd1-image-bytes');

    const authHeaders = { Authorization: `Basic ${btoa('admin:secret')}` };
    const listRes = await worker.fetch(new Request('https://example.com/api/manage/list', { headers: authHeaders }), env);
    assert.strictEqual(listRes.status, 200);
    const listed = JSON.parse(await listRes.text());
    assert.strictEqual(listed.keys.length, 1);
    const longId = listed.keys[0].name;

    const blockRes = await worker.fetch(new Request(`https://example.com/api/manage/block/${longId}`, { headers: authHeaders }), env);
    assert.strictEqual(JSON.parse(await blockRes.text()).ListType, 'Block');

    const delRes = await worker.fetch(new Request(`https://example.com/api/manage/delete/${longId}`, { headers: authHeaders }), env);
    assert.strictEqual(delRes.status, 200);
    assert.strictEqual(img_d1.rows.size, 0, 'delete should remove both metadata and short link mapping');
  });

  it('reports metadataStore status in setup-status', async function () {
    const { getSetupStatus } = await import('../functions/utils/setup-status.js');

    const d1Ok = getSetupStatus({ TG_Bot_Token: 't', TG_Chat_ID: '-1', img_d1: createMockD1() });
    assert.strictEqual(d1Ok.checks.dashboard, 'ok');
    assert.strictEqual(d1Ok.checks.metadataStore, 'd1');
    assert.deepStrictEqual(d1Ok.problems, []);

    const d1Missing = getSetupStatus({ TG_Bot_Token: 't', TG_Chat_ID: '-1', METADATA_STORE: 'd1' });
    assert.strictEqual(d1Missing.checks.dashboard, 'missing-d1-binding');
    assert.ok(d1Missing.problems.some(p => p.message.includes('img_d1')));
  });
});
