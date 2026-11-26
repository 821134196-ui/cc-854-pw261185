import { mkdir, open, rename, rm } from 'node:fs/promises';
import path from 'node:path';

/**
 * Test/demo fault injection. Set e.g. FAULT_POINT=manifest-before-rename to
 * SIGKILL the process after the complete temp file is fsynced but before the
 * atomic rename. Restarting must ignore the temp/staging artifact and recover
 * from the last committed manifest plus the event log.
 */
export async function maybeFault(point) {
  if (process.env.FAULT_POINT === point) {
    // Synchronous hard kill: no shutdown hooks or partial in-memory state can
    // accidentally clean up the staging artifact.
    process.kill(process.pid, 'SIGKILL');
  }
}

export async function fsyncDirectory(dir) {
  const handle = await open(dir, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Durable atomic JSON write:
 *   temp file in same directory -> write -> fsync(file) -> rename -> fsync(dir).
 * Readers can only observe the previous complete file or the new complete file.
 */
export async function writeJsonAtomic(filePath, value, { faultName = null } = {}) {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmp = path.join(
    dir,
    `.${path.basename(filePath)}.tmp-${process.pid}-${Date.now().toString(36)}-${Math.random()
      .toString(36)
      .slice(2, 8)}`,
  );

  let handle;
  try {
    handle = await open(tmp, 'wx', 0o600);
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;

    if (faultName) await maybeFault(`${faultName}-before-rename`);
    await maybeFault(`before-rename:${path.basename(filePath)}`);

    await rename(tmp, filePath);
    await fsyncDirectory(dir);

    if (faultName) await maybeFault(`${faultName}-after-rename`);
    await maybeFault(`after-rename:${path.basename(filePath)}`);
  } finally {
    if (handle) await handle.close().catch(() => {});
    // If rename succeeded, rm ENOENT is ignored. If it failed, remove temp.
    await rm(tmp, { force: true }).catch(() => {});
  }
}

export async function readJson(filePath) {
  const { readFile } = await import('node:fs/promises');
  return JSON.parse(await readFile(filePath, 'utf8'));
}
