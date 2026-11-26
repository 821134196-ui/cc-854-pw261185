import { createHash } from 'node:crypto';

/**
 * Stable JSON stringify used by checksums and the append-only event envelope.
 * Object keys are sorted so semantically equal records always hash equally.
 */
export function stableStringify(value) {
  const seen = new WeakSet();
  return JSON.stringify(value, (_key, val) => {
    if (val && typeof val === 'object') {
      if (seen.has(val)) throw new TypeError('Cyclic value is not supported');
      seen.add(val);
      if (!Array.isArray(val)) {
        return Object.fromEntries(
          Object.keys(val)
            .sort()
            .map((k) => [k, val[k]]),
        );
      }
    }
    return val;
  });
}

export function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function keyCompare(a, b) {
  return Buffer.compare(Buffer.from(String(a), 'utf8'), Buffer.from(String(b), 'utf8'));
}

/**
 * A tiny lexicographically ordered index.
 *
 * The public read path uses this object only after startup recovery. Rebuilds
 * clone it, replay events into the clone, and atomically swap the reference.
 */
export class OrderedIndex {
  constructor(entries = []) {
    /** @type {string[]} */
    this.keys = [];
    /** @type {Map<string, object>} */
    this.records = new Map();
    for (const entry of entries) {
      if (entry && typeof entry.key === 'string') this.set(entry.key, entry);
    }
  }

  get size() {
    return this.keys.length;
  }

  lowerBound(key) {
    let lo = 0;
    let hi = this.keys.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (keyCompare(this.keys[mid], key) < 0) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  has(key) {
    return this.records.has(key);
  }

  get(key) {
    return this.records.get(key);
  }

  set(key, record) {
    if (typeof key !== 'string' || key.length === 0) {
      throw new TypeError('Index key must be a non-empty string');
    }
    const pos = this.lowerBound(key);
    if (this.keys[pos] === key) {
      this.records.set(key, record);
    } else {
      this.keys.splice(pos, 0, key);
      this.records.set(key, record);
    }
    return this;
  }

  delete(key) {
    const pos = this.lowerBound(key);
    if (this.keys[pos] !== key) return false;
    this.keys.splice(pos, 1);
    this.records.delete(key);
    return true;
  }

  rename(oldKey, newKey, record) {
    if (!this.records.has(oldKey)) return false;
    this.delete(oldKey);
    this.set(newKey, record);
    return true;
  }

  clone() {
    return new OrderedIndex(this.toJSON());
  }

  /**
   * Ordered scan. `from` is inclusive, `to` is inclusive. `query` is a small
   * case-insensitive substring match over key, stable id and value.
   */
  scan(options = {}) {
    const {
      query = '',
      q = query,
      from = '',
      to = '',
      prefix = '',
      limit = 200,
      includeTotal = true,
    } = options;

    const needle = String(q ?? '').trim().toLocaleLowerCase();
    const prefixNeedle = String(prefix ?? '');
    const start = from ? this.lowerBound(from) : 0;
    const numericLimit = Number(limit);
    const max = Number.isFinite(numericLimit)
      ? Math.max(0, Math.min(Math.trunc(numericLimit), 5000))
      : 200;

    const matched = [];
    let total = 0;
    let truncated = false;

    for (let i = start; i < this.keys.length; i += 1) {
      const key = this.keys[i];
      if (to && keyCompare(key, to) > 0) break;
      if (prefixNeedle && !key.startsWith(prefixNeedle)) {
        // With a prefix, once keys are greater than the prefix upper bound we
        // could stop; continuing is still correct for this small index.
      }

      const record = this.records.get(key);
      let matches = true;
      if (prefixNeedle && !key.startsWith(prefixNeedle)) matches = false;
      if (needle) {
        const haystack = [
          record?.key,
          record?.id,
          typeof record?.value === 'string' ? record.value : stableStringify(record?.value ?? ''),
          record?.searchText ?? '',
        ]
          .filter(Boolean)
          .join('\n')
          .toLocaleLowerCase();
        if (!haystack.includes(needle)) matches = false;
      }

      if (matches) {
        total += 1;
        if (matched.length < max) matched.push(record);
        else truncated = true;
      }
    }

    return {
      items: matched,
      total: includeTotal ? total : matched.length,
      returned: matched.length,
      limit: max,
      truncated,
      from: from || null,
      to: to || null,
      query: needle || null,
      prefix: prefixNeedle || null,
    };
  }

  entries(options = {}) {
    return this.scan({ ...options, limit: options.limit ?? 5000 }).items;
  }

  toJSON() {
    return this.keys.map((key) => this.records.get(key));
  }

  checksum(appliedSeq = null) {
    return sha256(stableStringify({ appliedSeq, entries: this.toJSON() }));
  }
}

/** Apply one durable event to any OrderedIndex (active or rebuilding). */
export function applyEvent(index, event) {
  if (!event || typeof event.type !== 'string') {
    throw new TypeError('Invalid event');
  }

  switch (event.type) {
    case 'insert':
    case 'update':
    case 'put': {
      if (!event.record?.key) throw new Error(`Event ${event.seq} lacks record`);
      index.set(event.record.key, structuredClone(event.record));
      break;
    }
    case 'rekey': {
      const { oldKey, newKey, record } = event;
      if (!oldKey || !newKey || !record?.key) {
        throw new Error(`Rekey event ${event.seq} is incomplete`);
      }
      // Replay is based on the append-only source of truth. Removing first also
      // handles the unusual case where a target placeholder exists.
      index.delete(oldKey);
      index.set(newKey, structuredClone(record));
      break;
    }
    case 'delete': {
      const key = event.key ?? event.record?.key;
      if (!key) throw new Error(`Delete event ${event.seq} lacks key`);
      index.delete(key);
      break;
    }
    default:
      throw new Error(`Unknown event type: ${event.type}`);
  }
  return index;
}

/** Compare two ordered indexes and classify key/move/value differences. */
export function diffIndexes(oldIndex, newIndex) {
  const oldEntries = oldIndex.toJSON();
  const newEntries = newIndex.toJSON();
  const oldByKey = new Map(oldEntries.map((r) => [r.key, r]));
  const newByKey = new Map(newEntries.map((r) => [r.key, r]));
  const oldById = new Map(oldEntries.map((r) => [r.id, r]));
  const newById = new Map(newEntries.map((r) => [r.id, r]));

  const added = [];
  const removed = [];
  const changed = [];
  const moved = [];

  for (const next of newEntries) {
    const prev = oldByKey.get(next.key);
    if (!prev) {
      const oldRecordForId = next.id ? oldById.get(next.id) : null;
      if (oldRecordForId && oldRecordForId.key !== next.key) {
        moved.push({
          id: next.id,
          fromKey: oldRecordForId.key,
          toKey: next.key,
          oldValue: oldRecordForId.value ?? null,
          newValue: next.value ?? null,
          valueChanged: stableStringify(oldRecordForId.value ?? null) !== stableStringify(next.value ?? null),
        });
      } else {
        added.push({ key: next.key, record: next });
      }
    } else if (stableStringify(prev.value ?? null) !== stableStringify(next.value ?? null)) {
      changed.push({ key: next.key, oldRecord: prev, newRecord: next });
    }
  }

  for (const prev of oldEntries) {
    if (!newByKey.has(prev.key)) {
      const newRecordForId = prev.id ? newById.get(prev.id) : null;
      if (!newRecordForId || newRecordForId.key === prev.key) {
        removed.push({ key: prev.key, record: prev });
      }
    }
  }

  let equal = 0;
  for (const next of newEntries) {
    const prev = oldByKey.get(next.key);
    if (prev && stableStringify(prev) === stableStringify(next)) equal += 1;
  }

  const changedKeyCount = changed.length;
  return {
    identical:
      added.length === 0 &&
      removed.length === 0 &&
      changedKeyCount === 0 &&
      moved.length === 0 &&
      oldEntries.length === newEntries.length,
    counts: {
      old: oldEntries.length,
      next: newEntries.length,
      added: added.length,
      removed: removed.length,
      changed: changedKeyCount,
      moved: moved.length,
      equal,
    },
    added,
    removed,
    changed,
    moved,
  };
}
