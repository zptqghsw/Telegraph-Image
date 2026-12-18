const assert = require('assert');
const { createMockKV, installFetchMock, muteConsole } = require('./helpers');

function createMockAssets(map = {}) {
  const calls = [];
  return {
    calls,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      calls.push(pathname);
      if (Object.prototype.hasOwnProperty.call(map, pathname)) {
        return new Response(map[pathname], {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }
      return new Response('Not Found', { status: 404 });
    },
  };
}

function createMockR2() {
  const store = new Map();
  return {
    async put(key, value, options = {}) {
      store.set(key, { value, options });
    },
    async get(key) {
      const entry = store.get(key);
      if (!entry) return null;
      return {
        body: entry.value,
        httpEtag: '"mock-etag"',
        writeHttpMetadata(headers) {
          const contentType = entry.options?.httpMetadata?.contentType;
          if (contentType) headers.set('Content-Type', contentType);
        },
      };
    },
  };
}

describe('worker router', function () {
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

  async function getWorker() {
    return (await import('../src/worker.js')).default;
  }

  it('delegates static pages and unknown routes to ASSETS', async function () {
    const worker = await getWorker();
    const ASSETS = createMockAssets({ '/': 'home', '/admin': 'dashboard' });

    const homeRes = await worker.fetch(new Request('https://example.com/'), { ASSETS });
    assert.strictEqual(homeRes.status, 200);
    assert.strictEqual(await homeRes.text(), 'home');

    const adminRes = await worker.fetch(new Request('https://example.com/admin'), { ASSETS });
    assert.strictEqual(adminRes.status, 200);
    assert.strictEqual(await adminRes.text(), 'dashboard');

    const missRes = await worker.fetch(new Request('https://example.com/missing.js'), { ASSETS });
    assert.strictEqual(missRes.status, 404);
    assert.deepStrictEqual(ASSETS.calls, ['/', '/admin', '/missing.js']);
  });

  it('routes GET /api/config to config handler and falls back on non-GET', async function () {
    const worker = await getWorker();
    const ASSETS = createMockAssets();

    const getRes = await worker.fetch(
      new Request('https://example.com/api/config'),
      { ASSETS, disable_telemetry: 'true', SITE_NAME: 'Worker Host' }
    );
    assert.strictEqual(getRes.status, 200);
    const body = JSON.parse(await getRes.text());
    assert.strictEqual(body.siteName, 'Worker Host');

    const postRes = await worker.fetch(
      new Request('https://example.com/api/config', { method: 'POST' }),
      { ASSETS, disable_telemetry: 'true' }
    );
    assert.strictEqual(postRes.status, 404);
  });

  it('routes /api/bing/wallpaper through the API middleware', async function () {
    const worker = await getWorker();
    fetchMock = installFetchMock(async input => {
      assert.ok(String(input).startsWith('https://cn.bing.com/HPImageArchive.aspx'));
      return Response.json({ images: [{ url: '/bing.jpg' }] });
    });

    const res = await worker.fetch(
      new Request('https://example.com/api/bing/wallpaper'),
      { disable_telemetry: 'true' }
    );
    assert.strictEqual(res.status, 200);
    const data = JSON.parse(await res.text());
    assert.strictEqual(data.status, true);
    assert.deepStrictEqual(data.data, [{ url: '/bing.jpg' }]);
  });

  it('routes POST /upload and serves the uploaded R2 file via /file/:id', async function () {
    const worker = await getWorker();
    const img_url = createMockKV();
    const img_r2 = createMockR2();
    const ASSETS = createMockAssets();
    const env = {
      ASSETS,
      img_url,
      img_r2,
      STORAGE_PROVIDER: 'r2',
      disable_telemetry: 'true',
    };

    const formData = new FormData();
    formData.append('file', new File(['hello-worker'], 'hello.png', { type: 'image/png' }));

    const uploadRes = await worker.fetch(
      new Request('https://example.com/upload', { method: 'POST', body: formData }),
      env
    );
    assert.strictEqual(uploadRes.status, 200);
    const [{ src }] = JSON.parse(await uploadRes.text());
    assert.ok(src.startsWith('/file/r2-'));

    const fileRes = await worker.fetch(new Request(`https://example.com${src}`), env);
    assert.strictEqual(fileRes.status, 200);
    assert.strictEqual(fileRes.headers.get('Content-Type'), 'image/png');
    assert.strictEqual(await fileRes.text(), 'hello-worker');

    const getUploadRes = await worker.fetch(new Request('https://example.com/upload'), env);
    assert.strictEqual(getUploadRes.status, 404);
  });

  it('rejects nested or empty /file paths to static fallback', async function () {
    const worker = await getWorker();
    const ASSETS = createMockAssets();

    const emptyRes = await worker.fetch(new Request('https://example.com/file/'), { ASSETS, disable_telemetry: 'true' });
    const nestedRes = await worker.fetch(new Request('https://example.com/file/a/b'), { ASSETS, disable_telemetry: 'true' });
    assert.strictEqual(emptyRes.status, 404);
    assert.strictEqual(nestedRes.status, 404);
    assert.deepStrictEqual(ASSETS.calls, ['/file/', '/file/a/b']);
  });

  it('enforces manage auth middleware and routes manage API endpoints', async function () {
    const worker = await getWorker();
    const img_url = createMockKV({
      'cat.png': {
        TimeStamp: 1710000000000,
        ListType: 'None',
        Label: 'None',
        liked: false,
        fileName: 'cat.png',
        fileSize: 10,
      },
    });
    const env = {
      img_url,
      BASIC_USER: 'admin',
      BASIC_PASS: 'secret',
      disable_telemetry: 'true',
    };

    const unauthRes = await worker.fetch(new Request('https://example.com/api/manage/list'), env);
    assert.strictEqual(unauthRes.status, 401);

    const authHeaders = { Authorization: `Basic ${btoa('admin:secret')}` };

    const checkRes = await worker.fetch(new Request('https://example.com/api/manage/check', { headers: authHeaders }), env);
    assert.strictEqual(checkRes.status, 200);
    assert.strictEqual(await checkRes.text(), 'true');

    const listRes = await worker.fetch(new Request('https://example.com/api/manage/list', { headers: authHeaders }), env);
    assert.strictEqual(listRes.status, 200);
    assert.deepStrictEqual(JSON.parse(await listRes.text()).keys.map(k => k.name), ['cat.png']);

    const renameRes = await worker.fetch(
      new Request('https://example.com/api/manage/editName/cat.png?newName=kitty.png', { headers: authHeaders }),
      env
    );
    assert.strictEqual(renameRes.status, 200);
    assert.strictEqual(img_url.snapshot('cat.png').metadata.fileName, 'kitty.png');

    const toggleRes = await worker.fetch(
      new Request('https://example.com/api/manage/toggleLike/cat.png', { headers: authHeaders }),
      env
    );
    assert.strictEqual(toggleRes.status, 200);
    assert.strictEqual(JSON.parse(await toggleRes.text()).liked, true);

    const blockRes = await worker.fetch(
      new Request('https://example.com/api/manage/block/cat.png', { headers: authHeaders }),
      env
    );
    assert.strictEqual(blockRes.status, 200);
    assert.strictEqual(JSON.parse(await blockRes.text()).ListType, 'Block');

    const whiteRes = await worker.fetch(
      new Request('https://example.com/api/manage/white/cat.png', { headers: authHeaders }),
      env
    );
    assert.strictEqual(whiteRes.status, 200);
    assert.strictEqual(JSON.parse(await whiteRes.text()).ListType, 'White');

    const loginRes = await worker.fetch(
      new Request('https://example.com/api/manage/login', { headers: authHeaders }),
      env
    );
    assert.strictEqual(loginRes.status, 302);
    assert.strictEqual(loginRes.headers.get('Location'), 'https://example.com/admin.html');

    const logoutRes = await worker.fetch(
      new Request('https://example.com/api/manage/logout', { headers: authHeaders }),
      env
    );
    assert.strictEqual(logoutRes.status, 401);

    const delRes = await worker.fetch(
      new Request('https://example.com/api/manage/delete/cat.png', { headers: authHeaders }),
      env
    );
    assert.strictEqual(delRes.status, 200);
    assert.strictEqual(img_url.snapshot('cat.png'), undefined);
  });
});
