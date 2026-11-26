import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { OrderedIndex, applyEvent, diffIndexes } from '../lib/ordered-index.js';
import { IndexService } from '../lib/service.js';

async function makeService(seedDemo = false) {
  const dir = await mkdtemp(path.join(tmpdir(), 'ordered-index-test-'));
  const service = new IndexService({ dataDir: dir, seedDemo, rebuildDelayMs: 0 });
  await service.init();
  return { dir, service };
}

async function waitForStatus(service, statuses, timeoutMs = 1000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const status = service.rebuild?.status;
    if (statuses.includes(status)) return service.rebuild;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${statuses.join('/')}; current=${service.rebuild?.status}`);
}

test('OrderedIndex stores keys in lexicographic UTF-8 order and scans ranges', () => {
  const index = new OrderedIndex();
  index.set('user:2', { key: 'user:2', value: 'b' });
  index.set('user:10', { key: 'user:10', value: 'ten' });
  index.set('é', { key: 'é', value: 'e-accent' });
  index.set('z', { key: 'z', value: 'z' });

  assert.deepEqual(index.toJSON().map((r) => r.key), ['user:10', 'user:2', 'z', 'é']);

  const range = index.scan({ from: 'user:10', to: 'z', limit: 10 });
  assert.deepEqual(range.items.map((r) => r.key), ['user:10', 'user:2', 'z']);

  const found = index.scan({ q: 'ten' });
  assert.equal(found.total, 1);
  assert.equal(found.items[0].key, 'user:10');

  const paginated = index.scan({ limit: '2' });
  assert.equal(paginated.limit, 2);
  assert.equal(paginated.items.length, 2);
});

test('diffIndexes classifies insert, rekey, update and delete', () => {
  const oldIndex = new OrderedIndex([
    { id: 'a', key: 'a', value: 1 },
    { id: 'm', key: 'old', value: 'same' },
    { id: 'c', key: 'c', value: 'old' },
    { id: 'd', key: 'd', value: 'delete-me' },
  ]);
  const nextIndex = new OrderedIndex([
    { id: 'a', key: 'a', value: 1 },
    { id: 'm', key: 'new', value: 'same' },
    { id: 'c', key: 'c', value: 'new' },
    { id: 'n', key: 'n', value: 'added' },
  ]);

  const diff = diffIndexes(oldIndex, nextIndex);
  assert.equal(diff.counts.added, 1);
  assert.equal(diff.counts.removed, 1);
  assert.equal(diff.counts.moved, 1);
  assert.equal(diff.counts.changed, 1);
  assert.equal(diff.moved[0].fromKey, 'old');
  assert.equal(diff.moved[0].toKey, 'new');
});

test('service accepts writes during rebuild, catches post-snapshot changes and switches', async () => {
  const { dir, service } = await makeService();
  try {
    await service.write({ action: 'insert', key: 'a', value: 'A' });
    await service.write({ action: 'insert', key: 'b', value: 'B' });
    await service.write({ action: 'insert', key: 'c', value: 'C' });

    service.startRebuild({ delayMs: 0 });
    await waitForStatus(service, ['ready', 'verified']);

    // These writes happen after the rebuild snapshot.
    await service.write({ action: 'insert', key: 'd', value: 'D' });
    await service.write({ action: 'rekey', oldKey: 'a', newKey: 'a2' });
    await service.write({ action: 'delete', key: 'b' });

    let view = service.getRebuildView();
    assert.equal(view.pendingCount, 3);
    assert.equal(view.diff.counts.added, 1);
    assert.equal(view.diff.counts.moved, 1);
    assert.equal(view.diff.counts.removed, 1);

    const caught = await service.catchUpRebuild();
    assert.equal(caught.catchUp.count, 3);
    assert.equal(caught.rebuild.diff.identical, true);

    const verified = await service.verifyRebuild();
    assert.equal(verified.verification.ok, true);

    const switched = await service.switchRebuild();
    assert.equal(switched.status, 'switched');
    assert.equal(service.active, service.rebuild.index);

    const keys = service.scanRecords({ limit: 100 }).items.map((r) => r.key);
    assert.deepEqual(keys, ['a2', 'c', 'd']);
    assert.equal(service.getRecord('a2').value, 'A');
    assert.throws(() => service.getRecord('b'), /不存在/);

    // Writes after switch stay readable, but terminal rebuild comparison must
    // remain frozen and verify/catch-up must not downgrade "switched".
    await service.write({ action: 'insert', key: 'post-switch', value: 'live' });
    const secondCatchUp = await service.catchUpRebuild();
    assert.equal(secondCatchUp.catchUp.alreadySwitched, true);
    const secondVerify = await service.verifyRebuild();
    assert.equal(secondVerify.status, 'switched');
    const terminalView = service.getRebuildView();
    assert.equal(terminalView.status, 'switched');
    assert.equal(terminalView.pendingCount, 0);
    assert.equal(terminalView.postSwitchWriteCount, 1);
    assert.equal(terminalView.next.entries.some((r) => r.key === 'post-switch'), false);
    assert.ok(service.active.has('post-switch'));

    const replay = service.verifyReplay();
    assert.equal(replay.ok, true);
  } finally {
    await service.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('restart replays committed suffix and ignores uncommitted half/staging files', async () => {
  const { dir, service } = await makeService();
  try {
    await service.write({ action: 'insert', key: 'one', value: 1 });
    await service.write({ action: 'insert', key: 'two', value: 2 });
    service.startRebuild({ delayMs: 0 });
    await waitForStatus(service, ['ready']);
    await service.switchRebuild();
    await service.write({ action: 'rekey', oldKey: 'one', newKey: 'one-renamed' });
    await service.write({ action: 'insert', key: 'three', value: 3 });
    await service.close();

    // Simulate leftovers from a hard crash while writing a new manifest/index.
    await mkdir(path.join(dir, 'staging', 'rb-half'), { recursive: true });
    await writeFile(path.join(dir, 'staging', 'rb-half', 'base-index.json.tmp'), '{ half written');
    await writeFile(path.join(dir, '.manifest.json.tmp-999'), '{ "half": true');

    const restarted = new IndexService({ dataDir: dir, seedDemo: false, rebuildDelayMs: 0 });
    await restarted.init();
    assert.equal(restarted.recovery.source, 'committed-index-plus-event-replay');
    assert.equal(restarted.recovery.replayedEvents, 2);

    const keys = restarted.scanRecords({ limit: 100 }).items.map((r) => r.key);
    assert.deepEqual(keys, ['one-renamed', 'three', 'two']);
    assert.equal(restarted.getRecord('one-renamed').value, '1');
    assert.equal(restarted.verifyReplay().ok, true);
    await restarted.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('invalid manifest never exposes half index; startup falls back to full event replay', async () => {
  const { dir, service } = await makeService();
  try {
    await service.write({ action: 'insert', key: 'persisted', value: 'from log' });
    await service.close();

    await writeFile(path.join(dir, 'manifest.json'), '{ this is not a complete manifest');

    const restarted = new IndexService({ dataDir: dir, seedDemo: false });
    await restarted.init();
    assert.equal(restarted.recovery.source, 'full-event-replay');
    assert.equal(restarted.active.size, 1);
    assert.equal(restarted.getRecord('persisted').value, 'from log');
    await restarted.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('torn final event line is truncated and does not block recovery', async () => {
  const { dir, service } = await makeService();
  try {
    await service.write({ action: 'insert', key: 'durable', value: 'yes' });
    await service.close();

    const logPath = path.join(dir, 'events.log');
    const { appendFile } = await import('node:fs/promises');
    await appendFile(logPath, '{"checksum":"broken","event":{"seq":2,"type":"insert"');

    const restarted = new IndexService({ dataDir: dir, seedDemo: false });
    await restarted.init();
    assert.equal(restarted.events.length, 1);
    assert.equal(restarted.recovery.eventLog.repaired.reason, 'truncated-final-event');
    assert.equal(restarted.getRecord('durable').value, 'yes');
    await restarted.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('serialized write queue gives parallel writes unique contiguous LSNs', async () => {
  const { dir, service } = await makeService();
  try {
    await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        service.write({ action: 'insert', key: `key:${String(i).padStart(3, '0')}`, value: i }),
      ),
    );

    assert.deepEqual(service.events.map((event) => event.seq), Array.from({ length: 50 }, (_, i) => i + 1));
    assert.equal(service.active.size, 50);
    assert.equal(service.scanRecords({ q: 'key:', limit: '100' }).items.length, 50);
    assert.equal(service.verifyReplay().ok, true);
  } finally {
    await service.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('event application is deterministic for every operation type', () => {
  const index = new OrderedIndex();
  const events = [
    { seq: 1, type: 'insert', record: { id: '1', key: 'k1', value: 'v1' } },
    { seq: 2, type: 'update', record: { id: '1', key: 'k1', value: 'v2' } },
    { seq: 3, type: 'rekey', oldKey: 'k1', newKey: 'k2', record: { id: '1', key: 'k2', value: 'v2' } },
    { seq: 4, type: 'delete', key: 'k2' },
  ];
  for (const event of events) applyEvent(index, event);
  assert.equal(index.size, 0);
});
