import { onRequestPost as uploadPost } from '../functions/upload.js';
import { onRequest as fileMiddleware } from '../functions/file/_middleware.js';
import { onRequest as fileHandler } from '../functions/file/[id].js';
import { onRequest as apiMiddleware } from '../functions/api/_middleware.js';
import { onRequestGet as configGet } from '../functions/api/config.js';
import { onRequest as bingWallpaper } from '../functions/api/bing/wallpaper/index.js';
import { onRequest as manageMiddleware } from '../functions/api/manage/_middleware.js';
import { onRequest as manageCheck } from '../functions/api/manage/check.js';
import { onRequest as manageList } from '../functions/api/manage/list.js';
import { onRequest as manageLogin } from '../functions/api/manage/login.js';
import { onRequest as manageLogout } from '../functions/api/manage/logout.js';
import { onRequest as manageBlock } from '../functions/api/manage/block/[id].js';
import { onRequest as manageWhite } from '../functions/api/manage/white/[id].js';
import { onRequest as manageDelete } from '../functions/api/manage/delete/[id].js';
import { onRequest as manageEditName } from '../functions/api/manage/editName/[id].js';
import { onRequest as manageToggleLike } from '../functions/api/manage/toggleLike/[id].js';

const MANAGE_STATIC_ROUTES = {
  '/api/manage/check': manageCheck,
  '/api/manage/list': manageList,
  '/api/manage/login': manageLogin,
  '/api/manage/logout': manageLogout,
};

const MANAGE_ID_ROUTES = [
  ['/api/manage/block/', manageBlock],
  ['/api/manage/white/', manageWhite],
  ['/api/manage/delete/', manageDelete],
  ['/api/manage/editName/', manageEditName],
  ['/api/manage/toggleLike/', manageToggleLike],
];

function decodeSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function matchSingleSegment(pathname, prefix) {
  if (!pathname.startsWith(prefix)) return null;
  const rest = pathname.slice(prefix.length);
  if (!rest || rest.includes('/')) return null;
  return decodeSegment(rest);
}

async function serveStaticAsset(request, env) {
  if (env?.ASSETS && typeof env.ASSETS.fetch === 'function') {
    return env.ASSETS.fetch(request);
  }
  return new Response('Not Found', { status: 404 });
}

function runPipeline(handlers, request, env, ctx, params = {}, fallback = req => serveStaticAsset(req, env)) {
  let currentRequest = request;
  const data = {};
  let index = 0;

  const context = {
    get request() {
      return currentRequest;
    },
    env,
    params,
    data,
    functionPath: '',
    waitUntil(promise) {
      if (ctx && typeof ctx.waitUntil === 'function') {
        ctx.waitUntil(promise);
      }
    },
    passThroughOnException() {
      if (ctx && typeof ctx.passThroughOnException === 'function') {
        ctx.passThroughOnException();
      }
    },
    async next(input, init) {
      if (input !== undefined) {
        if (input instanceof Request) {
          currentRequest = input;
        } else {
          const targetUrl = new URL(input, currentRequest.url).toString();
          currentRequest = new Request(targetUrl, init);
        }
      }

      if (index < handlers.length) {
        const handler = handlers[index++];
        return handler(context);
      }

      return fallback(currentRequest);
    },
  };

  return context.next();
}

function resolveManageRoute(pathname, normalizedPath) {
  const staticHandler = MANAGE_STATIC_ROUTES[normalizedPath];
  if (staticHandler) {
    return { handler: staticHandler, params: {} };
  }

  for (const [prefix, handler] of MANAGE_ID_ROUTES) {
    const id = matchSingleSegment(pathname, prefix);
    if (id !== null) {
      return { handler, params: { id } };
    }
  }

  return null;
}

export default {
  async fetch(request, env = {}, ctx = {}) {
    const url = new URL(request.url);
    const { pathname } = url;
    const normalizedPath = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
    const method = request.method.toUpperCase();

    if (pathname === '/upload') {
      if (method === 'POST') {
        return runPipeline([uploadPost], request, env, ctx, {}, () => new Response('Not Found', { status: 404 }));
      }
      return serveStaticAsset(request, env);
    }

    const fileId = matchSingleSegment(pathname, '/file/');
    if (fileId !== null) {
      return runPipeline([...fileMiddleware, fileHandler], request, env, ctx, { id: fileId });
    }

    if (normalizedPath === '/api/config') {
      const handlers = (method === 'GET' || method === 'HEAD')
        ? [...apiMiddleware, configGet]
        : [...apiMiddleware];
      return runPipeline(handlers, request, env, ctx);
    }

    if (normalizedPath === '/api/bing/wallpaper') {
      return runPipeline([...apiMiddleware, bingWallpaper], request, env, ctx);
    }

    if (pathname === '/api/manage' || pathname.startsWith('/api/manage/')) {
      const matched = resolveManageRoute(pathname, normalizedPath);
      const handlers = matched
        ? [...apiMiddleware, ...manageMiddleware, matched.handler]
        : [...apiMiddleware, ...manageMiddleware];
      return runPipeline(handlers, request, env, ctx, matched ? matched.params : {});
    }

    if (pathname === '/api' || pathname.startsWith('/api/')) {
      return runPipeline([...apiMiddleware], request, env, ctx);
    }

    return serveStaticAsset(request, env);
  },
};
