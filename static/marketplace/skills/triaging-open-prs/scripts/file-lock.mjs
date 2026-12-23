// A lock file for the swarm's state files, shared by the per-PR ledger and the open questions.
//
// A lock is a file created exclusively with an ownership token inside. A run that finds it waits, and takes over
// a lock that went stale (a crashed run's) under a guard file, so it can never remove a live lock. A run that holds
// the lock renews it on a heartbeat, so a long review, API call, or merge is never mistaken for a crashed run.

import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rm, stat, utimes } from 'node:fs/promises';
import path from 'node:path';

export class LockTimeoutError extends Error {}
/** The lock was taken over while the run still held it, so the run's exclusive access was not guaranteed. */
export class LockLostError extends Error {}

export const LOCK_STALE_MS = 10 * 60 * 1000; // a crashed run's lock is taken over after this long
export const LOCK_HEARTBEAT_MS = LOCK_STALE_MS / 4; // a live run renews its lock this often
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
 * @param {number} [staleMs] how old a lock must be to count as stale
 * @returns {Promise<boolean>} true when the caller now holds the lock
 */
export async function reclaimStaleLock(lockFile, observedMtimeMs, token, now = Date.now, staleMs = LOCK_STALE_MS) {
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
      const stillTheStaleLock = current.mtimeMs === observedMtimeMs && now() - current.mtimeMs > staleMs;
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
 * @param {string} lockFile
 * @param {number} deadline when to give up waiting, in epoch milliseconds
 * @param {number} [staleMs] how old a lock must be to count as stale
 * @returns {Promise<{lockFile: string, token: string}>}
 */
export async function acquireFileLock(lockFile, deadline, staleMs = LOCK_STALE_MS) {
  const token = randomUUID();
  await mkdir(path.dirname(lockFile), { recursive: true });
  for (;;) {
    if (await createExclusive(lockFile, token)) return { lockFile, token };
    const held = await statOrNull(lockFile);
    if (held && Date.now() - held.mtimeMs > staleMs
      && await reclaimStaleLock(lockFile, held.mtimeMs, token, Date.now, staleMs)) {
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

/**
 * Renew a lock this run holds by touching it, but only while it still carries this run's token. A lock that now
 * carries another run's token was taken over, so it is left alone.
 * @returns {Promise<boolean>} true when the lock was renewed, false when it is no longer this run's
 */
export async function renewFileLock({ lockFile, token }) {
  const owner = await readFile(lockFile, 'utf8').catch((err) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  if (owner !== token) return false;
  const now = new Date();
  await utimes(lockFile, now, now);
  // A takeover can land between the check and the touch, and the touch then reaches the new owner's lock (which only
  // postpones its reclaim). Read the token again, so the old run learns it lost the lock instead of assuming it holds it.
  const after = await readFile(lockFile, 'utf8').catch((err) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  return after === token;
}

/** Renew the lock on a timer until stopped. Reports whether the lock was lost or a renewal failed. */
function startHeartbeat(lock, intervalMs) {
  const state = { lost: false, failure: null };
  const timer = setInterval(async () => {
    try {
      if (!(await renewFileLock(lock))) {
        state.lost = true;
        clearInterval(timer);
      }
    } catch (err) {
      state.failure = err; // reported when the run ends; a failed renewal must not crash the timer
      clearInterval(timer);
    }
  }, intervalMs);
  timer.unref(); // the heartbeat alone never keeps the process alive
  return { state, stop: () => clearInterval(timer) };
}

/**
 * Run fn while holding the lock, so a check and the write it guards cannot interleave with another run. While fn
 * runs, the lock is renewed every `heartbeatMs`, so a long operation is never taken for a crashed run's lock. When
 * the lock was taken over anyway, or a renewal failed, the run throws after fn returns so the caller knows.
 * @param {string} lockFile
 * @param {(lock: {assertHeld: () => Promise<void>}) => Promise<*>} fn gets `assertHeld`, which throws LockLostError
 *   when the lock is no longer this run's
 * @param {number} [waitMs] how long to wait for the lock
 * @param {{staleMs?: number, heartbeatMs?: number}} [options] the stale limit and the renewal interval
 */
export async function withFileLock(lockFile, fn, waitMs = LOCK_WAIT_MS, { staleMs = LOCK_STALE_MS, heartbeatMs = staleMs / 4 } = {}) {
  const lock = await acquireFileLock(lockFile, Date.now() + waitMs, staleMs);
  const heartbeat = startHeartbeat(lock, heartbeatMs);
  let result;
  // Handed to fn, so it can check right before a write it must not repeat that this run still holds the lock.
  const assertHeld = async () => {
    if (heartbeat.state.failure) throw heartbeat.state.failure;
    if (heartbeat.state.lost || (await readFile(lockFile, 'utf8').catch(() => null)) !== lock.token) {
      throw new LockLostError(`The lock was taken over while this run held it: ${lockFile}`);
    }
  };
  try {
    result = await fn({ assertHeld });
  } finally {
    heartbeat.stop();
    await releaseFileLock(lock);
  }
  if (heartbeat.state.failure) throw heartbeat.state.failure;
  if (heartbeat.state.lost) throw new LockLostError(`The lock was taken over while this run held it: ${lockFile}`);
  return result;
}
