import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

async function waitReady(base, child, logs) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`server exited early (${child.exitCode})\n${logs}`);
    }
    try {
      const response = await fetch(`${base}/api/health`);
      if (response.ok) return;
    } catch {
      // retry until deadline
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`server did not become ready\n${logs}`);
}

test('HTTP server serves UI and runs rebuild/search workflow', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'ordered-index-http-'));
  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(root, 'server.js')], {
    cwd: root,
    env: {
      ...process.env,
      DATA_DIR: dataDir,
      PORT: String(port),
      HOST: '127.0.0.1',
      SEED_DEMO: '0',
      REBUILD_DELAY_MS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let logs = '';
  child.stdout.on('data', (chunk) => {
    logs += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    logs += chunk.toString();
  });

  try {
    await waitReady(base, child, logs);

    const html = await fetch(`${base}/`).then((r) => r.text());
    assert.match(html, /可重放有序索引服务/);
    assert.match(html, /对比旧、新索引/);

    async function post(p, body) {
      const response = await fetch(base + p, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      });
      const json = await response.json();
      assert.equal(response.ok, true, JSON.stringify(json));
      assert.equal(json.ok, true);
      return json;
    }

    await post('/api/records', { action: 'insert', key: 'http:a', value: 'alpha' });
    await post('/api/rebuild/start', { delayMs: 0 });
    for (let i = 0; i < 100; i += 1) {
      const rebuildState = await fetch(`${base}/api/rebuild`).then((r) => r.json());
      if (rebuildState.rebuild?.status !== 'building') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await post('/api/records', { action: 'insert', key: 'http:b', value: 'beta' });
    await post('/api/records/rekey', { oldKey: 'http:a', newKey: 'http:a2' });
    await post('/api/rebuild/switch', {});

    const result = await fetch(`${base}/api/records?q=http`).then((r) => r.json());
    assert.deepEqual(result.items.map((r) => r.key).sort(), ['http:a2', 'http:b']);

    const state = await fetch(`${base}/api/state`).then((r) => r.json());
    assert.equal(state.rebuild.status, 'switched');
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
    await rm(dataDir, { recursive: true, force: true });
  }
});
