// A lock file for the swarm's state files, shared by the per-PR ledger and the open questions.
//
// A lock is a file created exclusively with an ownership token inside. A run that finds it waits, and takes over
// a lock that went stale (a crashed run's) under a guard file, so it can never remove a live lock.

import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';

export class LockTimeoutError extends Error {}

export const LOCK_STALE_MS = 10 * 60 * 1000; // a crashed run's lock is taken over after this long
const GUARD_STALE_MS = 30 * 1000; // the reclaim guard is held for milliseconds, so a much older one is a crashed run's
export const LOCK_WAIT_MS = 30 * 1000;
const LOCK_POLL_MS = 50;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Create a file exclusively, writing the owner's token into it. False when the file already exists. */
async function createExclusive(file, token) {
  let handle;
  try {
    handle = await open(file, 'wx');
  } catch (err) {
    if (err.code === 'EEXIST') return false;
    throw err;
  }
  try {
    await handle.writeFile(token);
  } finally {
    await handle.close();
  }
  return true;
}

const statOrNull = (file) => stat(file).catch((err) => {
  if (err.code === 'ENOENT') return null;
  throw err;
});

/**
 * Take over a lock that went stale. Removing the stale lock and creating the new one are not one atomic step, so
 * a process that saw the lock go stale could remove a live lock that another process had created in the meantime.
 * A guard file, created exclusively, serializes reclaims: under it the lock is looked at again, and it is removed
 * only when it is still the very file that was seen stale (same modification time, still older than the limit).
 * The new lock is created before the guard is released, so no second reclaim can interleave.
 * @param {string} lockFile
 * @param {number} observedMtimeMs the modification time of the lock when it was seen stale
 * @param {string} token the caller's ownership token, written into the new lock
 * @param {() => number} [now]
 * @returns {Promise<boolean>} true when the caller now holds the lock
 */
export async function reclaimStaleLock(lockFile, observedMtimeMs, token, now = Date.now) {
  const guardFile = `${lockFile}.reclaim`;
  if (!(await createExclusive(guardFile, token))) {
    // Someone else is reclaiming. A guard that has outlived any reclaim belongs to a crashed run.
    const guard = await statOrNull(guardFile);
    if (guard && now() - guard.mtimeMs > GUARD_STALE_MS) await rm(guardFile, { force: true });
    return false;
  }
  try {
    const current = await statOrNull(lockFile);
    if (current) {
      const stillTheStaleLock = current.mtimeMs === observedMtimeMs && now() - current.mtimeMs > LOCK_STALE_MS;
      if (!stillTheStaleLock) return false; // another run replaced it: it is live, leave it alone
      await rm(lockFile, { force: true });
    }
    return await createExclusive(lockFile, token);
  } finally {
    await rm(guardFile, { force: true });
  }
}

/**
 * Create the lock file exclusively, with an ownership token inside; wait while another run holds it, and take
 * over a stale one through `reclaimStaleLock`.
 * @returns {Promise<{lockFile: string, token: string}>}
 */
export async function acquireFileLock(lockFile, deadline) {
  const token = randomUUID();
  await mkdir(path.dirname(lockFile), { recursive: true });
  for (;;) {
    if (await createExclusive(lockFile, token)) return { lockFile, token };
    const held = await statOrNull(lockFile);
    if (held && Date.now() - held.mtimeMs > LOCK_STALE_MS
      && await reclaimStaleLock(lockFile, held.mtimeMs, token)) {
      return { lockFile, token };
    }
    if (Date.now() > deadline) throw new LockTimeoutError(`Timed out waiting for the lock: ${lockFile}`);
    await sleep(LOCK_POLL_MS);
  }
}

/** Remove the lock only when it still carries this run's token, so a run never removes a lock it does not own. */
export async function releaseFileLock({ lockFile, token }) {
  const owner = await readFile(lockFile, 'utf8').catch((err) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  if (owner === token) await rm(lockFile, { force: true });
}

/** Run fn while holding the lock, so a check and the write it guards cannot interleave with another run. */
export async function withFileLock(lockFile, fn, waitMs = LOCK_WAIT_MS) {
  const lock = await acquireFileLock(lockFile, Date.now() + waitMs);
  try {
    return await fn();
  } finally {
    await releaseFileLock(lock);
  }
}
