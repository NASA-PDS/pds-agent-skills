import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CliUsageError, EXIT, run } from '../static/marketplace/skills/triaging-open-prs/scripts/ledger-cli.mjs';
import {
  DEFAULT_REPING_DAYS, Ledger, LedgerError, MAX_REMINDERS, COMMENT_KINDS,
} from '../static/marketplace/skills/triaging-open-prs/scripts/ledger.mjs';
import { PRODUCTS_FIXTURE } from './helpers.mjs';

const REPO = 'example-org/example-app';
const SHA = '1111111111111111111111111111111111111111';
const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-12-01T00:00:00Z'); // the swarm's Request changes review
const iso = (ms) => new Date(ms).toISOString();
const PR = ['--provider', 'github', '--repo', REPO, '--number', '12'];

let dir;

/** Give every test in the enclosing describe its own empty state directory. */
function useStateDir() {
  beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), 'pr-swarm-reping-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
}

/** A ledger that holds the given swarm comments: [kind, days after T0]. */
async function ledgerWith(...comments) {
  const ledger = await Ledger.load({ dir, provider: 'github', repo: REPO, number: 12 });
  for (const [kind, days] of comments) ledger.recordComment({ kind, sha: SHA, url: null, postedAt: iso(T0 + days * DAY) });
  return ledger;
}

const stateAt = (ledger, days, { activityDays = 0, repingDays } = {}) => ledger.reminderState({
  lastActivityAt: iso(T0 + activityDays * DAY), now: T0 + days * DAY, repingDays,
});

describe('#79 a reminder follows the swarm\'s own request when nobody has acted', () => {
  useStateDir();

  it('has the settings the user chose: seven days, at most three reminders, and a kind of its own', () => {
    assert.equal(DEFAULT_REPING_DAYS, 7);
    assert.equal(MAX_REMINDERS, 3);
    assert.ok(COMMENT_KINDS.includes('review-reminder'));
  });

  it('has nothing to remind of when the swarm asked for nothing', async () => {
    const ledger = await ledgerWith(['stale-nudge', 0], ['approval-pending', 0]);
    assert.equal(stateAt(ledger, 30).action, 'none');
    assert.equal(stateAt(await ledgerWith(), 30).action, 'none');
  });

  it('waits out the period after a Request changes review, then reminds', async () => {
    const ledger = await ledgerWith(['review', 0]);
    assert.equal(stateAt(ledger, 6).action, 'wait');
    const due = stateAt(ledger, 7);
    assert.equal(due.action, 'remind');
    assert.equal(due.reminders, 0);
    assert.equal(due.since, iso(T0));
    assert.equal(stateAt(ledger, 7, { repingDays: 3 }).action, 'remind');
    assert.equal(stateAt(ledger, 2, { repingDays: 3 }).action, 'wait');
  });

  it('reminds after a ping about failing checks or a conflict as well', async () => {
    assert.equal(stateAt(await ledgerWith(['ping-author', 0]), 8).action, 'remind');
  });

  it('does not remind when the author acted after the swarm\'s last comment, however long ago', async () => {
    const ledger = await ledgerWith(['review', 0]);
    assert.equal(stateAt(ledger, 60, { activityDays: 2 }).action, 'wait');
    assert.equal(stateAt(ledger, 60, { activityDays: 0 }).action, 'remind', 'no activity after the review itself');
  });

  it('reminds again after each further idle period, at most three times, then escalates to the user', async () => {
    const ledger = await ledgerWith(['review', 0]);
    assert.equal(stateAt(ledger, 7).action, 'remind');
    ledger.recordComment({ kind: 'review-reminder', sha: SHA, url: null, postedAt: iso(T0 + 7 * DAY) });
    assert.equal(stateAt(ledger, 13, { activityDays: 7 }).action, 'wait');
    const second = stateAt(ledger, 14, { activityDays: 7 });
    assert.equal(second.action, 'remind');
    assert.equal(second.reminders, 1);
    ledger.recordComment({ kind: 'review-reminder', sha: SHA, url: null, postedAt: iso(T0 + 14 * DAY) });
    assert.equal(stateAt(ledger, 21, { activityDays: 14 }).action, 'remind');
    ledger.recordComment({ kind: 'review-reminder', sha: SHA, url: null, postedAt: iso(T0 + 21 * DAY) });
    const spent = stateAt(ledger, 28, { activityDays: 21 });
    assert.equal(spent.action, 'escalate');
    assert.equal(spent.reminders, 3);
    assert.equal(stateAt(ledger, 27, { activityDays: 21 }).action, 'wait', 'not before the period has passed');
  });

  it('starts counting again when the swarm makes a new request', async () => {
    const ledger = await ledgerWith(['review', 0], ['review-reminder', 7], ['review-reminder', 14], ['review-reminder', 21], ['ping-author', 30]);
    assert.equal(stateAt(ledger, 31, { activityDays: 30 }).action, 'wait');
    const fresh = stateAt(ledger, 37, { activityDays: 30 });
    assert.equal(fresh.action, 'remind');
    assert.equal(fresh.reminders, 0);
  });

  it('refuses a reminder period that is not a positive number', async () => {
    const ledger = await ledgerWith(['review', 0]);
    for (const repingDays of [0, -1, Number.NaN, Infinity]) {
      assert.throws(() => stateAt(ledger, 30, { repingDays }), LedgerError, String(repingDays));
    }
  });
});

describe('#79 the reminder goes through perform, once per idle period', () => {
  useStateDir();
  const calls = [];
  const runner = async (invocation) => { calls.push(invocation); return 'https://example.com/reminder'; };
  const comment = ['--', 'gh', 'pr', 'comment', '12', '--repo', REPO, '--body-file', '/tmp/reminder.md'];
  const context = (writes, nowMs) => ({
    env: {
      PR_SWARM_STATE_DIR: dir, PR_SWARM_PRODUCTS_FILE: PRODUCTS_FIXTURE, PR_SWARM_OWNERS: 'example-org', ...(writes === undefined ? {} : { PR_SWARM_WRITES: writes }),
    },
    runner,
    now: () => nowMs,
  });
  const remind = (activityDays, extra = []) => ['perform', '--class', 'comment', '--kind', 'review-reminder', '--sha', SHA,
    '--activity-at', iso(T0 + activityDays * DAY), ...extra, ...PR, ...comment];
  beforeEach(() => { calls.length = 0; });

  async function recordReview() {
    await run(['record-comment', ...PR, '--kind', 'review', '--sha', SHA, '--at', iso(T0)], context(undefined, T0));
  }

  it('posts a due reminder, records it, and posts no second one in the same period', async () => {
    await recordReview();
    const at = T0 + 8 * DAY;
    assert.equal((await run(remind(0), context('comment', at))).code, EXIT.OK);
    assert.equal(calls.length, 1);
    const again = await run(remind(0), context('comment', at));
    assert.equal(again.code, EXIT.NO);
    assert.match(again.out, /no reminder is due/);
    assert.equal(calls.length, 1);
    // A week later, with no reply, the next reminder is due.
    assert.equal((await run(remind(8), context('comment', at + 7 * DAY))).code, EXIT.OK);
    assert.equal(calls.length, 2);
  });

  it('does not post before the period has passed, or after the author acted', async () => {
    await recordReview();
    assert.equal((await run(remind(0), context('comment', T0 + 3 * DAY))).code, EXIT.NO);
    assert.equal((await run(remind(5), context('comment', T0 + 30 * DAY))).code, EXIT.NO);
    assert.equal(calls.length, 0);
  });

  it('is a dry run when the comment class is not enabled, and records nothing', async () => {
    await recordReview();
    const at = T0 + 8 * DAY;
    assert.equal((await run(remind(0), context(undefined, at))).code, EXIT.DRY_RUN);
    assert.equal(calls.length, 0);
    assert.equal((await run(remind(0), context('comment', at))).code, EXIT.OK, 'the dry run left the reminder due');
  });

  it('honors --reping-days and rejects one that is not a positive number', async () => {
    await recordReview();
    assert.equal((await run(remind(0, ['--reping-days', '3']), context('comment', T0 + 4 * DAY))).code, EXIT.OK);
    await assert.rejects(run(remind(0, ['--reping-days', '0']), context('comment', T0 + 40 * DAY)), CliUsageError);
    await assert.rejects(run(remind(0, ['--reping-days', 'soon']), context('comment', T0 + 40 * DAY)), CliUsageError);
  });

  it('needs the activity time, like a stale nudge', async () => {
    const noActivity = ['perform', '--class', 'comment', '--kind', 'review-reminder', '--sha', SHA, ...PR, ...comment];
    await assert.rejects(run(noActivity, context('comment', T0)), CliUsageError);
  });
});

describe('#79 should-remind tells the orchestrator what to do', () => {
  useStateDir();
  const ask = (days, extra = []) => run(['should-remind', ...PR, '--last-activity', iso(T0), ...extra], {
    env: { PR_SWARM_STATE_DIR: dir }, now: () => T0 + days * DAY,
  });
  const record = (kind, days) => run(['record-comment', ...PR, '--kind', kind, '--sha', SHA, '--at', iso(T0 + days * DAY)], { env: { PR_SWARM_STATE_DIR: dir } });

  it('says none, wait, remind, and escalate with exit codes the orchestrator can branch on', async () => {
    const none = await ask(30);
    assert.equal(none.code, EXIT.NO);
    assert.match(none.out, /^none/);
    await record('review', 0);
    const wait = await ask(3);
    assert.equal(wait.code, EXIT.NO);
    assert.match(wait.out, /^wait \(0 of 3 reminders sent; no activity for 3 days since 2026-12-01/);
    const due = await ask(7);
    assert.equal(due.code, EXIT.OK);
    assert.match(due.out, /^remind/);
    for (const days of [7, 14, 21]) await record('review-reminder', days);
    const spent = await ask(40);
    assert.equal(spent.code, EXIT.ESCALATE);
    assert.match(spent.out, /^escalate \(3 of 3 reminders sent/);
  });

  it('rejects a last-activity time that is not a time, and a period that is not a positive number', async () => {
    await assert.rejects(run(['should-remind', ...PR, '--last-activity', 'yesterday'], { env: { PR_SWARM_STATE_DIR: dir } }), CliUsageError);
    await assert.rejects(ask(1, ['--reping-days', '-2']), CliUsageError);
    await assert.rejects(run(['should-remind', ...PR], { env: { PR_SWARM_STATE_DIR: dir } }), CliUsageError);
  });
});
