#!/usr/bin/env node
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { IndexService, HttpError } from './lib/service.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const publicDir = path.join(__dirname, 'public');

const PORT = Number(process.env.PORT ?? process.env.WEB_PORT ?? 3000);
const HOST = process.env.HOST ?? '0.0.0.0';

const service = new IndexService({
  dataDir: process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data'),
});

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(data),
  });
  res.end(data);
}

function decodePathKey(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new HttpError(400, 'INVALID_PERCENT_ENCODING', 'URL 键包含非法的百分号编码');
  }
}

async function readJsonBody(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return {};
  const contentType = req.headers['content-type'] ?? '';
  if (!contentType.includes('application/json')) {
    // Also tolerate plain text/test clients that send a body without headers.
    if (!contentType) {
      // fall through and parse if non-empty
    } else {
      throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', '请使用 application/json 请求体');
    }
  }

  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_000_000) throw new HttpError(413, 'BODY_TOO_LARGE', '请求体过大');
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'INVALID_JSON', '请求体不是合法 JSON');
  }
}

async function serveStatic(req, res, pathname) {
  let relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const filePath = path.resolve(publicDir, relative);
  if (filePath !== publicDir && !filePath.startsWith(publicDir + path.sep)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  try {
    const data = await readFile(filePath);
    res.writeHead(200, {
      'content-type': MIME[path.extname(filePath)] ?? 'application/octet-stream',
      'cache-control': path.extname(filePath) === '.html' ? 'no-store' : 'public, max-age=30',
    });
    res.end(data);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

const server = createServer(async (req, res) => {
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
  res.setHeader('access-control-allow-headers', 'content-type');
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
  const pathname = url.pathname;

  try {
    if (req.method === 'GET' && ['/health', '/healthz', '/readyz'].includes(pathname)) {
      return sendJson(res, 200, { ok: true, status: 'ready', pid: process.pid });
    }

    if (pathname.startsWith('/api/')) {
      const body = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)
        ? await readJsonBody(req)
        : {};
      const query = Object.fromEntries(url.searchParams.entries());

      // Health is available only after init() has completed, so a restarting
      // process never serves reads from an unrecovered index.
      if (req.method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, { ok: true, status: 'ready', pid: process.pid });
      }

      if (req.method === 'GET' && pathname === '/api/state') {
        return sendJson(res, 200, service.getState());
      }

      if (req.method === 'GET' && pathname === '/api/records') {
        const result = service.scanRecords(query);
        return sendJson(res, 200, { ...result, active: service.getState().active });
      }

      if (req.method === 'GET' && pathname === '/api/records/exact' && query.key) {
        return sendJson(res, 200, { record: service.getRecord(query.key) });
      }

      if (req.method === 'GET' && /^\/api\/records\/[^/]+$/.test(pathname)) {
        const key = decodePathKey(pathname.slice('/api/records/'.length));
        return sendJson(res, 200, { record: service.getRecord(key) });
      }

      // Unified mutation endpoint used by the UI.
      if (req.method === 'POST' && pathname === '/api/write') {
        const result = await service.write(body);
        return sendJson(res, 200, result);
      }

      // Conventional endpoints as thin adapters over the same serialized log.
      if (req.method === 'POST' && pathname === '/api/records') {
        const action = body.action ?? (body.id || service.active.has(body.key) ? 'upsert' : 'insert');
        const result = await service.write({ ...body, action });
        return sendJson(res, 200, result);
      }

      if ((req.method === 'PUT' || req.method === 'PATCH') && pathname === '/api/records') {
        const result = await service.write({ ...body, action: body.action ?? 'upsert' });
        return sendJson(res, 200, result);
      }

      const recordKeyMatch = pathname.match(/^\/api\/records\/([^/]+)$/);
      if ((req.method === 'PUT' || req.method === 'PATCH') && recordKeyMatch) {
        const key = decodePathKey(recordKeyMatch[1]);
        const action =
          body.action ??
          (body.newKey && body.newKey !== key ? 'rekey' : body.new_key && body.new_key !== key ? 'rekey' : 'upsert');
        const result = await service.write({
          ...body,
          action,
          oldKey: key,
          key,
          newKey: body.newKey ?? body.new_key,
        });
        return sendJson(res, 200, result);
      }

      const recordRekeyMatch = pathname.match(/^\/api\/records\/([^/]+)\/rekey$/);
      if (req.method === 'POST' && recordRekeyMatch) {
        const oldKey = decodePathKey(recordRekeyMatch[1]);
        const result = await service.write({ ...body, action: 'rekey', oldKey });
        return sendJson(res, 200, result);
      }

      const recordDeleteActionMatch = pathname.match(/^\/api\/records\/([^/]+)\/delete$/);
      if (req.method === 'POST' && recordDeleteActionMatch) {
        const key = decodePathKey(recordDeleteActionMatch[1]);
        const result = await service.write({ ...body, action: 'delete', key });
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && pathname === '/api/records/rekey') {
        const result = await service.write({ ...body, action: 'rekey' });
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && pathname === '/api/records/delete') {
        const result = await service.write({ ...body, action: 'delete' });
        return sendJson(res, 200, result);
      }

      if (req.method === 'DELETE' && pathname === '/api/records') {
        const result = await service.write({ action: 'delete', key: query.key, ...body });
        return sendJson(res, 200, result);
      }

      if (req.method === 'DELETE' && /^\/api\/records\/[^/]+$/.test(pathname)) {
        const key = decodePathKey(pathname.slice('/api/records/'.length));
        const result = await service.write({ action: 'delete', key });
        return sendJson(res, 200, result);
      }

      if (req.method === 'GET' && pathname === '/api/events') {
        return sendJson(res, 200, { events: service.listEvents(query.limit) });
      }

      if (req.method === 'POST' && pathname === '/api/rebuild/start') {
        const view = await service.startRebuild(body);
        return sendJson(res, 200, { ok: true, rebuild: view });
      }

      if (req.method === 'GET' && pathname === '/api/rebuild') {
        return sendJson(res, 200, { rebuild: service.getRebuildView() });
      }

      if (req.method === 'POST' && pathname === '/api/rebuild/catch-up') {
        const result = await service.catchUpRebuild();
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (req.method === 'POST' && pathname === '/api/rebuild/verify') {
        const view = await service.verifyRebuild();
        return sendJson(res, 200, { ok: true, rebuild: view });
      }

      if (req.method === 'POST' && pathname === '/api/rebuild/switch') {
        const view = await service.switchRebuild();
        return sendJson(res, 200, { ok: true, rebuild: view });
      }

      if (req.method === 'POST' && pathname === '/api/admin/verify-replay') {
        return sendJson(res, 200, service.verifyReplay());
      }

      if (req.method === 'POST' && pathname === '/api/demo/reset') {
        const state = await service.resetDemo();
        return sendJson(res, 200, state);
      }

      return sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: `未知 API：${req.method} ${pathname}` } });
    }

    if (req.method === 'GET') {
      const served = await serveStatic(req, res, pathname);
      if (served) return;
      // SPA-ish fallback for non-API paths.
      const html = await readFile(path.join(publicDir, 'index.html'), 'utf8');
      res.writeHead(200, { 'content-type': MIME['.html'] });
      return res.end(html);
    }

    return sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed' } });
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    if (status >= 500) console.error('[server-error]', error);
    return sendJson(res, status, {
      ok: false,
      error: {
        code: error.code ?? 'INTERNAL',
        message: error.message ?? 'Internal error',
        details: error.details,
      },
    });
  }
});

async function main() {
  // Do not accept sockets until event-log replay and manifest validation have
  // finished; this is the process-level half-index protection.
  const state = await service.init();
  server.listen(PORT, HOST, () => {
    console.log(`[ordered-index] listening on http://${HOST}:${PORT}`);
    console.log(`[ordered-index] dataDir=${service.dataDir} lsn=${state.lastSeq} records=${state.active.count}`);
    if (process.env.FAULT_POINT) console.log(`[ordered-index] fault injection armed: ${process.env.FAULT_POINT}`);
  });
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    console.log(`[ordered-index] received ${signal}, closing`);
    server.close();
    try {
      await service.drainWrites();
      await service.close();
    } finally {
      process.exit(0);
    }
  });
}

main().catch((error) => {
  console.error('[ordered-index] startup failed:', error);
  process.exit(1);
});
