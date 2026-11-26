import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rm, truncate } from 'node:fs/promises';
import path from 'node:path';

import {
  OrderedIndex,
  applyEvent,
  diffIndexes,
  sha256,
  stableStringify,
} from './ordered-index.js';
import { writeJsonAtomic } from './storage.js';

export class HttpError extends Error {
  constructor(status, code, message, details = undefined) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const ACTIVE_REBUILD_STATUSES = new Set(['building', 'ready', 'verified', 'switching']);
const DEMO_RECORDS = [
  { key: 'user:1001', value: '林舟 · 已付款 · 等待发货' },
  { key: 'user:1002', value: '陈禾 · 购物车中有 3 件商品' },
  { key: 'order:2048', value: '机械键盘 × 1，发往杭州' },
  { key: 'metric:alpha', value: '有序索引重建演示数据' },
  { key: 'metric:beta', value: '按 UTF-8 键顺序扫描' },
];

function normalizeKey(key) {
  if (typeof key !== 'string') {
    throw new HttpError(400, 'INVALID_KEY', '键必须是字符串');
  }
  const trimmed = key.trim();
  if (!trimmed) throw new HttpError(400, 'INVALID_KEY', '键不能为空');
  if (trimmed.length > 256) throw new HttpError(400, 'INVALID_KEY', '键长度不能超过 256');
  // Control characters make logs and URLs needlessly ambiguous.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new HttpError(400, 'INVALID_KEY', '键不能包含控制字符');
  }
  return trimmed;
}

function normalizeValue(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value.slice(0, 8000);
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  const text = stableStringify(value);
  if (text.length > 16000) throw new HttpError(400, 'VALUE_TOO_LARGE', 'JSON 值过大');
  return value;
}

function summarizeEvent(event) {
  return {
    seq: event.seq,
    type: event.type,
    at: event.at,
    key: event.record?.key ?? event.key ?? event.newKey ?? event.oldKey ?? null,
    oldKey: event.oldKey ?? null,
    newKey: event.newKey ?? null,
    id: event.record?.id ?? null,
    value: event.record?.value ?? null,
  };
}

export class IndexService {
  constructor(options = {}) {
    this.dataDir = path.resolve(options.dataDir ?? process.env.DATA_DIR ?? path.join(process.cwd(), 'data'));
    this.seedDemo = options.seedDemo ?? process.env.SEED_DEMO !== '0';
    this.rebuildDelayMs = Number(
      options.rebuildDelayMs ?? process.env.REBUILD_DELAY_MS ?? 650,
    );

    this.eventLogPath = path.join(this.dataDir, 'events.log');
    this.manifestPath = path.join(this.dataDir, 'manifest.json');
    this.indexesDir = path.join(this.dataDir, 'indexes');
    this.stagingDir = path.join(this.dataDir, 'staging');
    this.quarantineDir = path.join(this.dataDir, 'quarantine');

    /** @type {any[]} */
    this.events = [];
    this.lastSeq = 0;
    this.active = new OrderedIndex();
    this.manifest = null;
    this.eventHandle = null;
    this.rebuild = null;
    this.recovery = { startedAt: new Date().toISOString() };
    this.lastReplayCheck = null;
    this.startedAt = Date.now();
    this.storageFatal = null;

    // Every acknowledged mutation and every final switch runs in this queue.
    // Long snapshot construction is deliberately outside the queue, so writes
    // remain accepted while the base index is being built.
    this.writeChain = Promise.resolve();
  }

  enqueue(task) {
    const run = this.writeChain.then(() => task());
    // Keep the chain alive after an expected request error.
    this.writeChain = run.catch(() => {});
    return run;
  }

  async init() {
    await mkdir(this.dataDir, { recursive: true });
    await mkdir(this.indexesDir, { recursive: true });
    await mkdir(this.stagingDir, { recursive: true });
    await mkdir(this.quarantineDir, { recursive: true });

    const loaded = await this._loadEventLog();
    this.events = loaded.events;
    this.lastSeq = this.events.length;
    this.recovery.eventLog = loaded.recovery;

    this.eventHandle = await open(this.eventLogPath, 'a', 0o600);

    const snapshot = await this._loadCommittedSnapshot();
    if (snapshot) {
      this.active = snapshot.index;
      this.manifest = snapshot.manifest;
      const suffix = this.events.filter((event) => event.seq > snapshot.appliedSeq);
      let expected = snapshot.appliedSeq + 1;
      for (const event of suffix) {
        if (event.seq !== expected) {
          throw new Error(`事件序列不连续：期望 ${expected}，实际 ${event.seq}`);
        }
        applyEvent(this.active, event);
        expected += 1;
      }
      this.recovery = {
        ...this.recovery,
        source: 'committed-index-plus-event-replay',
        snapshotSeq: snapshot.appliedSeq,
        replayedEvents: suffix.length,
        activeIndexFile: snapshot.manifest.activeIndexFile,
      };
    } else {
      this.active = new OrderedIndex();
      for (const event of this.events) applyEvent(this.active, event);
      this.recovery = {
        ...this.recovery,
        source: 'full-event-replay',
        snapshotSeq: 0,
        replayedEvents: this.events.length,
      };

      if (this.events.length === 0 && this.seedDemo) await this._seedDemo();
      await this._publishActiveSnapshot(this.lastSeq);
    }

    return this.getState();
  }

  async drainWrites() {
    await this.writeChain;
  }

  async close() {
    if (this.eventHandle) {
      await this.eventHandle.sync().catch(() => {});
      await this.eventHandle.close().catch(() => {});
      this.eventHandle = null;
    }
  }

  async _loadEventLog() {
    await mkdir(this.dataDir, { recursive: true });
    let text = '';
    try {
      text = await readFile(this.eventLogPath, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }

    const events = [];
    let stringOffset = 0;
    let validBytes = 0;
    let repaired = null;
    const totalBytes = Buffer.byteLength(text, 'utf8');

    while (stringOffset < text.length) {
      const newline = text.indexOf('\n', stringOffset);
      const line = newline === -1 ? text.slice(stringOffset) : text.slice(stringOffset, newline);
      const segmentEnd = newline === -1 ? text.length : newline + 1;
      const segmentBytes = Buffer.byteLength(text.slice(stringOffset, segmentEnd), 'utf8');

      if (line.trim() === '') {
        stringOffset = segmentEnd;
        validBytes += segmentBytes;
        continue;
      }

      let envelope;
      let checksumValid = false;
      try {
        envelope = JSON.parse(line);
        checksumValid =
          envelope &&
          typeof envelope === 'object' &&
          envelope.checksum === sha256(stableStringify(envelope.event));
      } catch {
        checksumValid = false;
      }

      if (!checksumValid) {
        if (newline === -1) {
          // A hard crash during append can leave a partial final line. No
          // acknowledged sequence is lost because the writer fsyncs a complete
          // line before responding.
          repaired = {
            reason: 'truncated-final-event',
            discardedBytes: totalBytes - validBytes,
          };
          break;
        }
        throw new Error(`事件日志第 ${events.length + 1} 条已损坏，拒绝在未知状态上提供读服务`);
      }

      const event = envelope.event;
      if (!event || event.seq !== events.length + 1) {
        throw new Error(`事件序列不连续：期望 ${events.length + 1}`);
      }
      events.push(event);
      stringOffset = segmentEnd;
      validBytes += segmentBytes;
    }

    if (validBytes < totalBytes) {
      await truncate(this.eventLogPath, validBytes);
      const handle = await open(this.eventLogPath, 'a');
      await handle.sync();
      await handle.close();
    }

    return { events, recovery: { eventCount: events.length, repaired } };
  }

  async _quarantine(filePath, reason) {
    try {
      const base = path.basename(filePath);
      const target = path.join(
        this.quarantineDir,
        `${base}.${new Date().toISOString().replace(/[:.]/g, '-')}.bad`,
      );
      await mkdir(this.quarantineDir, { recursive: true });
      const { rename } = await import('node:fs/promises');
      await rename(filePath, target);
      return { from: filePath, target, reason };
    } catch {
      return null;
    }
  }

  async _loadCommittedSnapshot() {
    let manifest;
    try {
      manifest = JSON.parse(await readFile(this.manifestPath, 'utf8'));
    } catch (error) {
      this.recovery.manifestLoad = error.code === 'ENOENT' ? 'missing' : 'invalid-json';
      if (error.code !== 'ENOENT') {
        this.recovery.quarantinedManifest = await this._quarantine(this.manifestPath, 'invalid-json');
      }
      return null;
    }

    try {
      if (manifest.format !== 'ordered-index-manifest/v1') {
        throw new Error('unsupported manifest format');
      }
      const indexPath = path.resolve(this.dataDir, manifest.activeIndexFile);
      if (indexPath !== this.indexesDir && !indexPath.startsWith(this.indexesDir + path.sep)) {
        throw new Error('index path escapes indexes directory');
      }
      const snapshot = JSON.parse(await readFile(indexPath, 'utf8'));
      const index = new OrderedIndex(snapshot.entries ?? []);
      const expectedDigest = index.checksum(manifest.appliedSeq);
      if (snapshot.checksum !== manifest.checksum || expectedDigest !== manifest.checksum) {
        throw new Error('index checksum mismatch');
      }
      if (typeof manifest.appliedSeq !== 'number' || manifest.appliedSeq < 0) {
        throw new Error('invalid appliedSeq');
      }
      if (manifest.appliedSeq > this.events.length) {
        throw new Error('manifest is ahead of replayable event log');
      }
      return { manifest, index, appliedSeq: manifest.appliedSeq };
    } catch (error) {
      this.recovery.manifestLoad = 'snapshot-unusable';
      this.recovery.snapshotError = error.message;
      this.recovery.quarantinedManifest = await this._quarantine(this.manifestPath, error.message);
      return null;
    }
  }

  async _appendEvent(event) {
    if (!this.eventHandle) throw new Error('Event log is not open');
    const checksum = sha256(stableStringify(event));
    const line = JSON.stringify({ checksum, event }) + '\n';
    await this.eventHandle.write(line);
    await this.eventHandle.sync();
  }

  async _seedDemo() {
    const now = new Date().toISOString();
    for (const [i, item] of DEMO_RECORDS.entries()) {
      const seq = this.events.length + 1;
      const record = {
        id: `demo-${i + 1}`,
        key: item.key,
        value: item.value,
        createdAt: now,
        updatedAt: now,
        version: seq,
      };
      const event = { seq, type: 'insert', at: now, record };
      await this._appendEvent(event);
      this.events.push(event);
      applyEvent(this.active, event);
    }
    this.lastSeq = this.events.length;
  }

  async _publishActiveSnapshot(seq = this.lastSeq) {
    const digest = this.active.checksum(seq);
    const fileName = `index-${String(seq).padStart(8, '0')}-${digest.slice(0, 12)}.json`;
    const relativeIndexFile = path.join('indexes', fileName);
    const fullIndexPath = path.join(this.dataDir, relativeIndexFile);
    const snapshot = {
      format: 'ordered-index-snapshot/v1',
      appliedSeq: seq,
      checksum: digest,
      entries: this.active.toJSON(),
    };
    await writeJsonAtomic(fullIndexPath, snapshot);

    const manifest = {
      format: 'ordered-index-manifest/v1',
      activeIndexFile: relativeIndexFile.split(path.sep).join('/'),
      appliedSeq: seq,
      checksum: digest,
      recordCount: this.active.size,
      updatedAt: new Date().toISOString(),
    };
    // Startup/reset publication does not arm the friendly switch fault point.
    // The exact basename fault hook in writeJsonAtomic remains available for
    // tests that intentionally want to interrupt initial publication.
    await writeJsonAtomic(this.manifestPath, manifest);
    this.manifest = manifest;
    return manifest;
  }

  // ---------------------------------------------------------------------------
  // Writes
  // ---------------------------------------------------------------------------

  async write(input = {}) {
    return this.enqueue(() => this._writeLocked(input));
  }

  async _writeLocked(input) {
    if (this.storageFatal) {
      throw new HttpError(
        503,
        'EVENT_LOG_FATAL',
        '事件日志此前持久化失败；为避免 LSN 分叉，请重启服务后再写入',
        { cause: this.storageFatal.message },
      );
    }
    const action = String(input.action ?? input.op ?? 'put').toLowerCase();
    const now = new Date().toISOString();
    let event;

    if (['add', 'insert', 'create'].includes(action)) {
      const key = normalizeKey(input.key);
      if (this.active.has(key)) {
        throw new HttpError(409, 'KEY_EXISTS', `键 ${key} 已存在；请使用改键或更新`);
      }
      const seq = this.lastSeq + 1;
      const record = {
        id: typeof input.id === 'string' && input.id.trim() ? input.id.trim() : randomUUID(),
        key,
        value: normalizeValue(input.value),
        createdAt: now,
        updatedAt: now,
        version: seq,
      };
      event = { seq, type: 'insert', at: now, record };
    } else if (['put', 'upsert', 'update', 'save'].includes(action)) {
      const key = normalizeKey(input.key);
      const existing = this.active.get(key);
      const seq = this.lastSeq + 1;
      if (existing) {
        const record = {
          ...structuredClone(existing),
          value: input.value === undefined ? existing.value : normalizeValue(input.value),
          updatedAt: now,
          version: seq,
        };
        event = { seq, type: 'update', at: now, record };
      } else {
        const record = {
          id: typeof input.id === 'string' && input.id.trim() ? input.id.trim() : randomUUID(),
          key,
          value: normalizeValue(input.value),
          createdAt: now,
          updatedAt: now,
          version: seq,
        };
        event = { seq, type: 'insert', at: now, record };
      }
    } else if (['rekey', 'rename', 'move', 'change-key'].includes(action)) {
      const oldKey = normalizeKey(input.oldKey ?? input.key ?? input.fromKey);
      const newKeyInput = input.newKey ?? input.toKey;
      const newKey =
        typeof newKeyInput === 'string' && newKeyInput.trim()
          ? normalizeKey(newKeyInput)
          : oldKey;
      const existing = this.active.get(oldKey);
      if (!existing) throw new HttpError(404, 'KEY_NOT_FOUND', `旧键 ${oldKey} 不存在`);

      if (oldKey === newKey) {
        if (input.value === undefined) {
          return { noop: true, record: existing, event: null, state: this.getState() };
        }
        const seq = this.lastSeq + 1;
        const record = {
          ...structuredClone(existing),
          value: normalizeValue(input.value),
          updatedAt: now,
          version: seq,
        };
        event = { seq, type: 'update', at: now, record };
      } else {
        if (this.active.has(newKey)) {
          throw new HttpError(409, 'TARGET_KEY_EXISTS', `新键 ${newKey} 已被占用`);
        }
        const seq = this.lastSeq + 1;
        const record = {
          ...structuredClone(existing),
          key: newKey,
          value: input.value === undefined ? existing.value : normalizeValue(input.value),
          updatedAt: now,
          version: seq,
        };
        event = { seq, type: 'rekey', at: now, oldKey, newKey, record };
      }
    } else if (['delete', 'remove', 'del'].includes(action)) {
      const key = normalizeKey(input.key ?? input.oldKey);
      const existing = this.active.get(key);
      if (!existing) throw new HttpError(404, 'KEY_NOT_FOUND', `键 ${key} 不存在`);
      const seq = this.lastSeq + 1;
      event = { seq, type: 'delete', at: now, key, record: structuredClone(existing) };
    } else {
      throw new HttpError(400, 'UNKNOWN_ACTION', `不支持的写入类型：${action}`);
    }

    try {
      await this._appendEvent(event);
    } catch (error) {
      // A failed fsync can still have left the complete write on disk. Freeze
      // the LSN instead of letting the next write reuse this sequence. Restart
      // replays the line if it is present or falls back to the prior LSN.
      this.storageFatal = error;
      throw new HttpError(
        503,
        'EVENT_LOG_WRITE_FAILED',
        '事件日志 fsync 失败；写入结果未知，后续写入已暂停，请检查磁盘并重启',
        { cause: error.message, seq: event.seq },
      );
    }
    this.events.push(event);
    applyEvent(this.active, event);
    this.lastSeq = event.seq;

    return {
      ok: true,
      event: summarizeEvent(event),
      record: event.record ?? null,
      state: this.getState(),
    };
  }

  scanRecords(query = {}) {
    return this.active.scan(query);
  }

  getRecord(key) {
    const normalized = normalizeKey(key);
    const record = this.active.get(normalized);
    if (!record) throw new HttpError(404, 'KEY_NOT_FOUND', `键 ${normalized} 不存在`);
    return record;
  }

  listEvents(limit = 30) {
    const max = Math.max(1, Math.min(Number(limit) || 30, 200));
    return this.events.slice(-max).reverse().map(summarizeEvent);
  }

  verifyReplay() {
    const replayed = new OrderedIndex();
    for (const event of this.events) applyEvent(replayed, event);
    const currentDigest = this.active.checksum(this.lastSeq);
    const replayDigest = replayed.checksum(this.lastSeq);
    const result = {
      ok: currentDigest === replayDigest,
      at: new Date().toISOString(),
      lastSeq: this.lastSeq,
      eventCount: this.events.length,
      currentDigest,
      replayDigest,
      recordCount: this.active.size,
    };
    this.lastReplayCheck = result;
    if (!result.ok) throw new HttpError(500, 'REPLAY_MISMATCH', '事件重放结果与当前索引不一致');
    return result;
  }

  // ---------------------------------------------------------------------------
  // Online rebuild
  // ---------------------------------------------------------------------------

  async startRebuild(options = {}) {
    return this.enqueue(() => this._startRebuildLocked(options));
  }

  _startRebuildLocked(options) {
    if (this.rebuild && ACTIVE_REBUILD_STATUSES.has(this.rebuild.status)) {
      throw new HttpError(409, 'REBUILD_ACTIVE', '已有索引重建任务正在进行或等待切换');
    }

    const id = `rb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const snapshotSeq = this.lastSeq;
    const snapshotIndex = this.active.clone();
    const stagingDir = path.join(this.stagingDir, id);

    this.rebuild = {
      id,
      status: 'building',
      startedAt: new Date().toISOString(),
      readyAt: null,
      verifiedAt: null,
      switchedAt: null,
      snapshotSeq,
      appliedSeq: snapshotSeq,
      baseDigest: null,
      verification: null,
      switchReport: null,
      error: null,
      buildDelayMs: Number(options.delayMs ?? this.rebuildDelayMs),
      stagingDir,
      snapshotIndex,
      index: snapshotIndex.clone(),
      comparisonOld: null,
      comparisonNew: null,
    };

    // Intentionally not awaited: writes must continue during the simulated
    // sorted-index construction.
    void this._buildSnapshotArtifacts(this.rebuild).catch((error) => {
      if (this.rebuild?.id === id) {
        this.rebuild.status = 'failed';
        this.rebuild.error = error.message;
      }
    });

    return this.getRebuildView();
  }

  async _buildSnapshotArtifacts(rb) {
    await mkdir(rb.stagingDir, { recursive: true });
    await writeJsonAtomic(path.join(rb.stagingDir, 'snapshot.json'), {
      format: 'rebuild-snapshot/v1',
      id: rb.id,
      appliedSeq: rb.snapshotSeq,
      entries: rb.snapshotIndex.toJSON(),
    });

    if (rb.buildDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, rb.buildDelayMs));
    }
    if (this.rebuild !== rb) return;

    rb.baseDigest = rb.index.checksum(rb.snapshotSeq);
    await writeJsonAtomic(path.join(rb.stagingDir, 'base-index.json'), {
      format: 'rebuild-base-index/v1',
      id: rb.id,
      appliedSeq: rb.snapshotSeq,
      checksum: rb.baseDigest,
      entries: rb.index.toJSON(),
    });
    if (this.rebuild !== rb) return;
    rb.status = 'ready';
    rb.readyAt = new Date().toISOString();
  }

  _requireRebuild() {
    if (!this.rebuild) throw new HttpError(404, 'NO_REBUILD', '当前没有索引重建任务');
    if (this.rebuild.status === 'failed') {
      throw new HttpError(500, 'REBUILD_FAILED', this.rebuild.error ?? '重建失败');
    }
    return this.rebuild;
  }

  async catchUpRebuild() {
    return this.enqueue(() => {
      const rb = this._requireRebuild();
      if (rb.status === 'switched') {
        return {
          rebuild: this.getRebuildView(),
          catchUp: { count: 0, alreadySwitched: true, events: [] },
        };
      }
      if (rb.status === 'building') {
        throw new HttpError(409, 'SNAPSHOT_BUILDING', '新索引快照仍在构建，请稍候再重放增量');
      }
      const report = this._catchUpLocked(rb);
      return { rebuild: this.getRebuildView(), catchUp: report };
    });
  }

  _catchUpLocked(rb) {
    const fromSeq = rb.appliedSeq;
    const pending = this.events.filter((event) => event.seq > rb.appliedSeq);
    for (const event of pending) applyEvent(rb.index, event);
    rb.appliedSeq = this.lastSeq;
    if (pending.length > 0) {
      rb.verification = null;
      if (rb.status === 'verified') rb.status = 'ready';
    }
    return {
      fromSeq,
      toSeq: this.lastSeq,
      count: pending.length,
      events: pending.map(summarizeEvent),
      caughtAt: new Date().toISOString(),
    };
  }

  async verifyRebuild() {
    return this.enqueue(() => {
      const rb = this._requireRebuild();
      if (rb.status === 'switched') {
        // Terminal state already contains the final pre-switch verification.
        // Do not downgrade it to "verified" or mutate the frozen comparison.
        return this.getRebuildView();
      }
      if (rb.status === 'building') {
        throw new HttpError(409, 'SNAPSHOT_BUILDING', '新索引快照仍在构建，尚不能校验');
      }
      const catchReport = this._catchUpLocked(rb);
      const report = this._buildVerificationLocked(rb, catchReport);
      rb.verification = report;
      if (!report.ok) {
        rb.status = 'mismatch';
        throw new HttpError(409, 'REBUILD_VERIFICATION_FAILED', '快照后的变更未全部正确追上', report);
      }
      rb.status = 'verified';
      rb.verifiedAt = report.at;
      return this.getRebuildView();
    });
  }

  _buildVerificationLocked(rb, catchReport = null) {
    const fresh = new OrderedIndex();
    for (const event of this.events) applyEvent(fresh, event);

    const targetDigest = rb.index.checksum(rb.appliedSeq);
    const replayDigest = fresh.checksum(this.lastSeq);
    let contiguous = true;
    for (let seq = rb.snapshotSeq + 1; seq <= this.lastSeq; seq += 1) {
      if (this.events[seq - 1]?.seq !== seq) {
        contiguous = false;
        break;
      }
    }

    const caughtUp = rb.appliedSeq === this.lastSeq;
    const digestMatch = targetDigest === replayDigest;
    const ok = caughtUp && contiguous && digestMatch;
    return {
      ok,
      at: new Date().toISOString(),
      snapshotSeq: rb.snapshotSeq,
      appliedSeq: rb.appliedSeq,
      currentSeq: this.lastSeq,
      pendingCount: Math.max(0, this.lastSeq - rb.appliedSeq),
      eventsAfterSnapshot: Math.max(0, this.lastSeq - rb.snapshotSeq),
      contiguous,
      caughtUp,
      digestMatch,
      targetDigest,
      replayDigest,
      caughtNow: catchReport?.count ?? 0,
      checks: [
        { id: 'sequence', label: '快照后事件序列连续', ok: contiguous },
        { id: 'caught-up', label: '新索引 appliedSeq 等于日志最新 LSN', ok: caughtUp },
        { id: 'digest', label: '增量重放结果与全量重放摘要一致', ok: digestMatch },
      ],
    };
  }

  async switchRebuild() {
    return this.enqueue(async () => {
      const rb = this._requireRebuild();
      if (rb.status === 'switched') {
        return { ...this.getRebuildView(), alreadySwitched: true };
      }
      if (rb.status === 'building') {
        throw new HttpError(409, 'SNAPSHOT_BUILDING', '新索引快照仍在构建，不能切换');
      }

      rb.status = 'switching';
      let catchReport;
      let verification;
      try {
        catchReport = this._catchUpLocked(rb);
        verification = this._buildVerificationLocked(rb, catchReport);
        rb.verification = verification;
        if (!verification.ok) {
          rb.status = 'mismatch';
          throw new HttpError(409, 'REBUILD_VERIFICATION_FAILED', '切换前最终校验未通过', verification);
        }

        const seq = this.lastSeq;
        const digest = rb.index.checksum(seq);
        const fileName = `index-${String(seq).padStart(8, '0')}-${digest.slice(0, 12)}.json`;
        const relativeIndexFile = path.join('indexes', fileName).split(path.sep).join('/');
        const fullIndexPath = path.join(this.indexesDir, fileName);

        await writeJsonAtomic(fullIndexPath, {
          format: 'ordered-index-snapshot/v1',
          appliedSeq: seq,
          checksum: digest,
          rebuildId: rb.id,
          entries: rb.index.toJSON(),
        });

        const manifest = {
          format: 'ordered-index-manifest/v1',
          activeIndexFile: relativeIndexFile,
          appliedSeq: seq,
          checksum: digest,
          recordCount: rb.index.size,
          rebuildId: rb.id,
          updatedAt: new Date().toISOString(),
        };
        // Fault injection may SIGKILL here, after the manifest temp file is
        // fsynced but before rename. The old manifest remains the reader root.
        await writeJsonAtomic(this.manifestPath, manifest, { faultName: 'manifest' });

        const oldActive = this.active;
        rb.comparisonOld = oldActive.clone();
        rb.comparisonNew = rb.index.clone();

        // The only reader-visible commit point in the live process.
        this.active = rb.index;
        this.manifest = manifest;

        rb.status = 'switched';
        rb.switchedAt = manifest.updatedAt;
        rb.switchReport = {
          ...verification,
          artifact: relativeIndexFile,
          manifest: 'manifest.json',
          catch: catchReport,
        };
        return this.getRebuildView();
      } catch (error) {
        if (this.rebuild === rb && rb.status === 'switching') rb.status = 'ready';
        throw error;
      }
    });
  }

  getRebuildView() {
    const rb = this.rebuild;
    if (!rb) return null;

    const currentSeq = this.lastSeq;
    const isSwitched = rb.status === 'switched' && rb.comparisonOld && rb.comparisonNew;
    const oldIndex = isSwitched ? rb.comparisonOld : this.active;
    // After switch, this.active === rb.index and later writes intentionally
    // mutate the live index. The comparison panel must keep the frozen clones.
    const newIndex = isSwitched ? rb.comparisonNew : rb.index;
    const diff = diffIndexes(oldIndex, newIndex);
    const switchSeq = rb.switchReport?.appliedSeq ?? rb.appliedSeq;

    return {
      id: rb.id,
      status: rb.status,
      startedAt: rb.startedAt,
      readyAt: rb.readyAt,
      verifiedAt: rb.verifiedAt,
      switchedAt: rb.switchedAt,
      snapshotSeq: rb.snapshotSeq,
      appliedSeq: isSwitched ? switchSeq : rb.appliedSeq,
      currentSeq,
      pendingCount: isSwitched ? 0 : Math.max(0, currentSeq - rb.appliedSeq),
      postSwitchWriteCount: isSwitched ? Math.max(0, currentSeq - switchSeq) : 0,
      eventsAfterSnapshot: Math.max(0, currentSeq - rb.snapshotSeq),
      buildDelayMs: rb.buildDelayMs,
      baseDigest: rb.baseDigest,
      error: rb.error,
      verification: rb.verification,
      switchReport: rb.switchReport,
      stagingPath: path.relative(process.cwd(), rb.stagingDir) || rb.stagingDir,
      old: {
        label: isSwitched ? '切换前旧索引（切换点冻结）' : '旧索引 / 当前读流量',
        count: oldIndex.size,
        digest: oldIndex.checksum(isSwitched ? switchSeq : currentSeq),
        entries: oldIndex.toJSON(),
      },
      next: {
        label: isSwitched ? '新索引（切换点冻结）' : '重建中的新索引',
        count: newIndex.size,
        digest: newIndex.checksum(rb.appliedSeq),
        entries: newIndex.toJSON(),
      },
      diff,
      activeRoot: this.manifest?.activeIndexFile ?? null,
    };
  }

  getState() {
    const activeDigest = this.active.checksum(this.lastSeq);
    return {
      ok: true,
      service: 'replayable-ordered-index',
      pid: process.pid,
      uptimeMs: Date.now() - this.startedAt,
      dataDir: this.dataDir,
      time: new Date().toISOString(),
      lastSeq: this.lastSeq,
      eventCount: this.events.length,
      active: {
        count: this.active.size,
        digest: activeDigest,
        shortDigest: activeDigest.slice(0, 12),
        manifestSeq: this.manifest?.appliedSeq ?? null,
        manifestFile: this.manifest?.activeIndexFile ?? null,
        persistedUpToDate: this.manifest?.appliedSeq === this.lastSeq,
      },
      recovery: this.recovery,
      lastReplayCheck: this.lastReplayCheck,
      rebuild: this.getRebuildView(),
    };
  }

  async resetDemo() {
    return this.enqueue(async () => {
      if (this.eventHandle) {
        await this.eventHandle.close().catch(() => {});
        this.eventHandle = null;
      }
      await rm(this.dataDir, { recursive: true, force: true });
      await mkdir(this.dataDir, { recursive: true });
      await mkdir(this.indexesDir, { recursive: true });
      await mkdir(this.stagingDir, { recursive: true });
      await mkdir(this.quarantineDir, { recursive: true });

      this.events = [];
      this.lastSeq = 0;
      this.active = new OrderedIndex();
      this.manifest = null;
      this.rebuild = null;
      this.lastReplayCheck = null;
      this.recovery = { resetAt: new Date().toISOString(), source: 'demo-reset' };
      this.eventHandle = await open(this.eventLogPath, 'a', 0o600);

      if (this.seedDemo) await this._seedDemo();
      await this._publishActiveSnapshot(this.lastSeq);
      this.recovery = { ...this.recovery, source: this.seedDemo ? 'fresh-demo-seed' : 'empty' };
      return this.getState();
    });
  }
}
