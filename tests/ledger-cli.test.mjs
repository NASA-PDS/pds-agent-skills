import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { classify } from '../static/marketplace/skills/triaging-open-prs/scripts/triage-prs.mjs';
import { CliUsageError, EXIT, parseArgv, run } from '../static/marketplace/skills/triaging-open-prs/scripts/ledger-cli.mjs';
import { MergeGuardError, UnknownWriteClassError, WriteShapeError } from '../static/marketplace/skills/triaging-open-prs/scripts/ledger.mjs';
import { NOW, OPTIONS, SKILL_DIR, githubRecord, gitlabRecord } from './helpers.mjs';

const CLI = path.join(SKILL_DIR, 'scripts', 'ledger-cli.mjs');
const execFileAsync = promisify(execFile);
const SHA = '1111111111111111111111111111111111111111';
const NEW_SHA = '2222222222222222222222222222222222222222';
const PR = ['--provider', 'github', '--repo', 'example-org/example-app', '--number', '12'];

let dir;

/** Give every test in the enclosing describe its own empty state directory. */
function useStateDir() {
  beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), 'pr-swarm-cli-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
}

/** Run the real command line against this test's own state directory. */
async function cli(...args) {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath, [CLI, ...args], { env: { ...process.env, PR_SWARM_STATE_DIR: dir } },
    );
    return { code: 0, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err) {
    if (typeof err.code !== 'number') throw err;
    return { code: err.code, stdout: err.stdout.trim(), stderr: err.stderr.trim() };
  }
}

async function recordFile(record) {
  const file = path.join(dir, 'record.json');
  await writeFile(file, JSON.stringify(record));
  return file;
}

describe('#78 ledger command line: arguments', () => {
  it('splits a command, options, and the tokens after a bare --', () => {
    const parsed = parseArgv(['guard-merge', '--record-file', 'r.json', '--', 'gh', 'pr', 'merge', '1']);
    assert.equal(parsed.command, 'guard-merge');
    assert.equal(parsed.options['record-file'], 'r.json');
    assert.deepEqual(parsed.tail, ['gh', 'pr', 'merge', '1']);
  });

  it('rejects an unknown command, a stray argument, and an option with no value', () => {
    assert.throws(() => parseArgv(['frobnicate']), CliUsageError);
    assert.throws(() => parseArgv(['show', 'stray']), CliUsageError);
    assert.throws(() => parseArgv(['show', '--repo']), CliUsageError);
  });
});

describe('#78 ledger command line: a comment is never posted twice', () => {
  useStateDir();

  it('says post, then skip after the comment is recorded, then post again for a new commit', async () => {
    assert.equal((await cli('should-post', ...PR, '--kind', 'stale-nudge', '--sha', SHA)).code, EXIT.OK);
    assert.equal((await cli('record-comment', ...PR, '--kind', 'stale-nudge', '--sha', SHA)).code, EXIT.OK);
    assert.equal((await cli('should-post', ...PR, '--kind', 'stale-nudge', '--sha', SHA)).code, EXIT.NO);
    assert.equal((await cli('should-post', ...PR, '--kind', 'stale-nudge', '--sha', NEW_SHA)).code, EXIT.OK);
  });

  it('keeps one kind from blocking another', async () => {
    await cli('record-comment', ...PR, '--kind', 'ping-author', '--sha', SHA);
    assert.equal((await cli('should-post', ...PR, '--kind', 'review', '--sha', SHA)).code, EXIT.OK);
  });

  it('nudges again only after new activity following the last nudge', async () => {
    assert.equal((await cli('should-nudge', ...PR, '--last-activity', '2026-12-01T00:00:00Z')).code, EXIT.OK);
    await cli('record-comment', ...PR, '--kind', 'stale-nudge', '--sha', SHA, '--at', '2026-12-05T00:00:00Z');
    assert.equal((await cli('should-nudge', ...PR, '--last-activity', '2026-12-01T00:00:00Z')).code, EXIT.NO);
    assert.equal((await cli('should-nudge', ...PR, '--last-activity', '2026-12-07T00:00:00Z')).code, EXIT.OK);
  });
});

describe('#78 ledger command line: runs and round trips', () => {
  useStateDir();

  it('records the last run and counts completed round trips', async () => {
    await cli('record-run', ...PR, '--sha', SHA, '--route', 'review');
    assert.equal((await cli('round-trip', ...PR)).stdout, '1');
    assert.equal((await cli('round-trip', ...PR)).stdout, '2');
    const shown = JSON.parse((await cli('show', ...PR)).stdout);
    assert.equal(shown.lastSeenSha, SHA);
    assert.equal(shown.lastRoute, 'review');
    assert.equal(shown.roundTrips, 2);
  });

  it('keeps the last reviewed commit when a triage run records a newer head', async () => {
    await cli('record-review', ...PR, '--sha', SHA);
    await cli('record-run', ...PR, '--sha', NEW_SHA, '--route', 'review');
    const shown = JSON.parse((await cli('show', ...PR)).stdout);
    assert.equal(shown.lastReviewedSha, SHA);
    assert.equal(shown.lastSeenSha, NEW_SHA);
    assert.equal((await cli('record-review', ...PR)).code, EXIT.USAGE, 'a review needs its commit');
  });

  it('does not lose a round trip, a comment, or a run when the mutations race', async () => {
    const env = { PR_SWARM_STATE_DIR: dir };
    await Promise.all([
      ...Array.from({ length: 6 }, () => run(['round-trip', ...PR], { env })),
      run(['record-comment', ...PR, '--kind', 'review', '--sha', SHA], { env }),
      run(['record-run', ...PR, '--sha', SHA, '--route', 'review'], { env }),
    ]);
    const shown = JSON.parse((await run(['show', ...PR], { env })).out);
    assert.equal(shown.roundTrips, 6);
    assert.equal(shown.comments.length, 1);
    assert.equal(shown.lastSeenSha, SHA);
  });

  it('shows an empty ledger for a PR it has not seen', async () => {
    const shown = JSON.parse((await cli('show', ...PR)).stdout);
    assert.deepEqual(shown.comments, []);
    assert.equal(shown.roundTrips, 0);
  });
});

describe('#78 ledger command line: merge guard', () => {
  useStateDir();

  const merge = ['--', 'gh', 'pr', 'merge', '12', '--repo', 'example-org/example-app', '--squash'];

  it('allows a plain squash merge of a record routed to merge with a passing verdict', async () => {
    const file = await recordFile(classify(githubRecord('approvedClean'), OPTIONS));
    const passed = ['--verifier-verdict', 'pass', '--verifier-head', SHA];
    assert.equal((await cli('guard-merge', '--record-file', file, ...passed, ...merge)).code, EXIT.OK);
  });

  it('rejects a pass that covers an earlier head, and a pass with no head', async () => {
    const file = await recordFile(classify(githubRecord('approvedClean'), OPTIONS));
    const earlier = await cli('guard-merge', '--record-file', file, '--verifier-verdict', 'pass', '--verifier-head', NEW_SHA, ...merge);
    assert.equal(earlier.code, EXIT.REJECTED);
    assert.match(earlier.stderr, /different commit/);
    assert.equal((await cli('guard-merge', '--record-file', file, '--verifier-verdict', 'pass', ...merge)).code, EXIT.REJECTED);
  });

  it('rejects a merge when the verifier verdict is missing or not pass', async () => {
    const file = await recordFile(classify(githubRecord('approvedClean'), OPTIONS));
    assert.equal((await cli('guard-merge', '--record-file', file, ...merge)).code, EXIT.REJECTED);
    assert.equal((await cli('guard-merge', '--record-file', file, '--verifier-verdict', 'fix', ...merge)).code, EXIT.REJECTED);
  });

  it('rejects --admin with exit 11 and says why', async () => {
    const file = await recordFile(classify(githubRecord('approvedClean'), OPTIONS));
    const result = await cli('guard-merge', '--record-file', file, '--verifier-verdict', 'pass', ...merge, '--admin');
    assert.equal(result.code, EXIT.REJECTED);
    assert.match(result.stderr, /--admin/);
  });

  it('rejects a PR whose route is not merge, even when it looks approved', async () => {
    const file = await recordFile(classify(githubRecord('approvedBlocked'), OPTIONS));
    assert.equal((await cli('guard-merge', '--record-file', file, ...merge)).code, EXIT.REJECTED);
  });

  it('rejects a GitLab merge request', async () => {
    const file = await recordFile(classify(gitlabRecord(), OPTIONS));
    assert.equal((await cli('guard-merge', '--record-file', file, ...merge)).code, EXIT.REJECTED);
  });

  it('rejects a command that is not gh pr merge', async () => {
    const file = await recordFile(classify(githubRecord('approvedClean'), OPTIONS));
    const result = await cli('guard-merge', '--record-file', file, '--', 'git', 'push', '--force');
    assert.equal(result.code, EXIT.REJECTED);
  });
});

describe('#78 ledger command line: every write goes through the gate', () => {
  useStateDir();

  const comment = ['--', 'gh', 'pr', 'comment', '12', '--repo', 'example-org/example-app', '--body-file', '/tmp/body.md'];
  const approve = ['--', 'gh', 'pr', 'review', '12', '--repo', 'example-org/example-app', '--approve'];
  const mergeCmd = ['--', 'gh', 'pr', 'merge', '12', '--repo', 'example-org/example-app', '--squash'];

  function recordingRunner(output = 'https://example.com/comment/1') {
    const calls = [];
    const runner = async (invocation) => {
      calls.push(invocation);
      return output;
    };
    runner.calls = calls;
    return runner;
  }

  // By default the fresh re-check before a merge returns the record it was given; a test passes its own to change it.
  const perform = (args, { writes, runner, refresh = async (record) => record }) => run(['perform', ...args], {
    env: { PR_SWARM_STATE_DIR: dir, ...(writes === undefined ? {} : { PR_SWARM_WRITES: writes }) },
    runner,
    refresh,
    now: () => NOW,
  });

  it('is a dry run when PR_SWARM_WRITES is not set: exit 12, nothing runs, nothing is recorded', async () => {
    const runner = recordingRunner();
    const result = await perform(['--class', 'comment', ...PR, '--kind', 'ping-author', '--sha', SHA, ...comment], { runner });
    assert.equal(result.code, EXIT.DRY_RUN);
    assert.match(result.out, /dry run: comment is not enabled/);
    assert.equal(runner.calls.length, 0);
    assert.equal((await cli('should-post', ...PR, '--kind', 'ping-author', '--sha', SHA)).code, EXIT.OK);
  });

  it('runs a comment once when its class is enabled, records it, and skips the rerun', async () => {
    const runner = recordingRunner();
    const args = ['--class', 'comment', ...PR, '--kind', 'ping-author', '--sha', SHA, ...comment];
    assert.equal((await perform(args, { writes: 'comment', runner })).code, EXIT.OK);
    assert.equal((await perform(args, { writes: 'comment', runner })).code, EXIT.NO);
    assert.equal(runner.calls.length, 1);
    assert.deepEqual(runner.calls[0], { command: 'gh', args: comment.slice(2) });
    const shown = JSON.parse((await cli('show', ...PR)).stdout);
    assert.equal(shown.comments.length, 1);
    assert.equal(shown.comments[0].url, 'https://example.com/comment/1');
  });

  it('a stale nudge needs --activity-at, posts once, and repeats only after new activity', async () => {
    const runner = recordingRunner();
    const nudge = (activityAt) => ['--class', 'comment', ...PR, '--kind', 'stale-nudge', '--sha', SHA, '--activity-at', activityAt, ...comment];
    const noActivity = ['--class', 'comment', ...PR, '--kind', 'stale-nudge', '--sha', SHA, ...comment];
    await assert.rejects(perform(noActivity, { writes: 'comment', runner }), CliUsageError);
    assert.equal((await perform(nudge('2026-11-01T00:00:00Z'), { writes: 'comment', runner })).code, EXIT.OK);
    assert.equal((await perform(nudge('2026-11-01T00:00:00Z'), { writes: 'comment', runner })).code, EXIT.NO);
    const later = new Date(NOW + 60 * 60 * 1000).toISOString();
    assert.equal((await perform(nudge(later), { writes: 'comment', runner })).code, EXIT.OK, 'same head commit, new activity');
    assert.equal(runner.calls.length, 2);
  });

  it('a review is one write per head commit: recorded in the ledger, and a rerun does not resubmit it', async () => {
    const runner = recordingRunner('https://example.com/review/1');
    const reviewApi = ['--', 'gh', 'api', '--method', 'POST', 'repos/example-org/example-app/pulls/12/reviews', '--input', '/tmp/review.json'];
    const args = ['--class', 'review', ...PR, '--kind', 'review', '--sha', SHA, ...reviewApi];
    assert.equal((await perform(args, { writes: 'review', runner })).code, EXIT.OK);
    assert.equal((await perform(args, { writes: 'review', runner })).code, EXIT.NO);
    assert.equal(runner.calls.length, 1);
    const shown = JSON.parse((await cli('show', ...PR)).stdout);
    assert.deepEqual(shown.comments.map((c) => c.kind), ['review']);
    const newHead = ['--class', 'review', ...PR, '--kind', 'review', '--sha', NEW_SHA, ...reviewApi];
    assert.equal((await perform(newHead, { writes: 'review', runner })).code, EXIT.OK, 'a new head commit is a new review');
  });

  it('rejects a command aimed at a repository that only ends with the locator repository', async () => {
    const runner = recordingRunner();
    const args = ['--class', 'comment', ...PR, '--kind', 'ping-author', '--sha', SHA,
      '--', 'gh', 'pr', 'comment', '12', '--repo', 'evil/example-org/example-app', '--body-file', '/tmp/body.md'];
    await assert.rejects(perform(args, { writes: 'comment', runner }), WriteShapeError);
    assert.equal(runner.calls.length, 0);
  });

  it('does not let one enabled class run another', async () => {
    const runner = recordingRunner();
    const result = await perform(['--class', 'approval', ...approve], { writes: 'comment,review', runner });
    assert.equal(result.code, EXIT.DRY_RUN);
    assert.equal(runner.calls.length, 0);
    assert.equal((await perform(['--class', 'approval', ...approve], { writes: 'approval', runner })).code, EXIT.OK);
    assert.equal(runner.calls.length, 1);
  });

  it('requires --kind and --sha for a comment, and refuses a program other than gh, glab, or git', async () => {
    const runner = recordingRunner();
    await assert.rejects(perform(['--class', 'comment', ...comment], { writes: 'comment', runner }), CliUsageError);
    await assert.rejects(perform(['--class', 'push', '--', 'curl', 'https://example.com'], { writes: 'push', runner }), CliUsageError);
    await assert.rejects(perform(['--class', 'push'], { writes: 'push', runner }), CliUsageError);
    assert.equal(runner.calls.length, 0);
  });

  it('rejects an unknown write class, in the command and in PR_SWARM_WRITES', async () => {
    const runner = recordingRunner();
    await assert.rejects(perform(['--class', 'delete-branch', ...approve], { writes: 'comment', runner }), UnknownWriteClassError);
    await assert.rejects(perform(['--class', 'comment', ...PR, '--kind', 'review', '--sha', SHA, ...comment], { writes: 'delete-branch', runner }), UnknownWriteClassError);
    assert.equal(runner.calls.length, 0);
  });

  it('never runs a command containing --admin, even when its class is enabled', async () => {
    const runner = recordingRunner();
    await assert.rejects(perform(['--class', 'push', '--', 'gh', 'pr', 'merge', '12', '--admin'], { writes: 'push', runner }), MergeGuardError);
    assert.equal(runner.calls.length, 0);
  });

  it('merge: a dry run without the class, the guard with it, and the exact command only', async () => {
    const runner = recordingRunner('merged');
    const file = await recordFile(classify(githubRecord('approvedClean'), OPTIONS));
    const base = ['--class', 'merge', '--record-file', file, '--verifier-verdict', 'pass', '--verifier-head', SHA, ...mergeCmd];
    assert.equal((await perform(base, { runner })).code, EXIT.DRY_RUN);
    assert.equal((await perform(base, { writes: 'comment', runner })).code, EXIT.DRY_RUN);
    assert.equal(runner.calls.length, 0);
    assert.equal((await perform(base, { writes: 'merge', runner })).code, EXIT.OK);
    assert.equal(runner.calls.length, 1);
  });

  it('merge: rejected without a passing verdict or for a different PR, and never reaches the runner', async () => {
    const runner = recordingRunner('merged');
    const file = await recordFile(classify(githubRecord('approvedClean'), OPTIONS));
    const noVerdict = ['--class', 'merge', '--record-file', file, ...mergeCmd];
    const otherPr = ['--class', 'merge', '--record-file', file, '--verifier-verdict', 'pass', '--verifier-head', SHA,
      '--', 'gh', 'pr', 'merge', '99', '--repo', 'example-org/example-app', '--squash'];
    const earlierHead = ['--class', 'merge', '--record-file', file, '--verifier-verdict', 'pass', '--verifier-head', NEW_SHA, ...mergeCmd];
    await assert.rejects(perform(noVerdict, { writes: 'merge', runner }), MergeGuardError);
    await assert.rejects(perform(otherPr, { writes: 'merge', runner }), MergeGuardError);
    await assert.rejects(perform(earlierHead, { writes: 'merge', runner }), MergeGuardError);
    assert.equal(runner.calls.length, 0);
  });

  it('merge: re-checks the PR on fresh data first, and only when merge is enabled', async () => {
    const runner = recordingRunner('merged');
    const file = await recordFile(classify(githubRecord('approvedClean'), OPTIONS));
    const args = ['--class', 'merge', '--record-file', file, '--verifier-verdict', 'pass', '--verifier-head', SHA, ...mergeCmd];
    let refreshed = 0;
    const blockedNow = async () => {
      refreshed += 1;
      return classify(githubRecord('approvedBlocked'), OPTIONS);
    };
    // A dry run reads nothing from the network.
    assert.equal((await perform(args, { runner, refresh: blockedNow })).code, EXIT.DRY_RUN);
    assert.equal(refreshed, 0);
    // The stored record says merge, but the PR is blocked now, so nothing runs.
    await assert.rejects(perform(args, { writes: 'merge', runner, refresh: blockedNow }), MergeGuardError);
    assert.equal(refreshed, 1);
    // The head moved since the verifier passed, so the verdict no longer applies.
    const moved = async () => ({ ...classify(githubRecord('approvedClean'), OPTIONS), head: NEW_SHA });
    await assert.rejects(perform(args, { writes: 'merge', runner, refresh: moved }), MergeGuardError);
    assert.equal(runner.calls.length, 0);
  });

  it('rejects a command that acts on a different PR than the locator, before anything runs', async () => {
    const runner = recordingRunner();
    const withKind = ['--class', 'comment', ...PR, '--kind', 'review', '--sha', SHA];
    const otherPr = ['--', 'gh', 'pr', 'comment', '99', '--repo', 'example-org/example-app', '--body-file', '/tmp/body.md'];
    const otherRepo = ['--', 'gh', 'pr', 'comment', '12', '--repo', 'example-org/other-app', '--body-file', '/tmp/body.md'];
    const noTarget = ['--', 'gh', 'pr', 'comment', '--body-file', '/tmp/body.md'];
    for (const command of [otherPr, otherRepo, noTarget]) {
      await assert.rejects(perform([...withKind, ...command], { writes: 'comment', runner }), WriteShapeError);
    }
    await assert.rejects(perform(['--class', 'review', ...PR, ...otherPr], { writes: 'review', runner }), WriteShapeError);
    assert.equal(runner.calls.length, 0);
    const shown = JSON.parse((await run(['show', ...PR], { env: { PR_SWARM_STATE_DIR: dir } })).out);
    assert.equal(shown.comments.length, 0, 'nothing was recorded for either PR');
  });

  it('refuses an approval that is not gh pr review --approve, and a review that is', async () => {
    const runner = recordingRunner();
    const review = (flag) => ['--', 'gh', 'pr', 'review', '12', '--repo', 'example-org/example-app', flag];
    await assert.rejects(perform(['--class', 'approval', ...review('--request-changes')], { writes: 'approval', runner }), WriteShapeError);
    await assert.rejects(perform(['--class', 'review', ...review('--approve')], { writes: 'review', runner }), WriteShapeError);
    assert.equal(runner.calls.length, 0);
  });

  it('refuses a merge-shaped command under any class but merge, and a command the class does not allow', async () => {
    const runner = recordingRunner();
    await assert.rejects(perform(['--class', 'comment', ...PR, '--kind', 'review', '--sha', SHA, ...mergeCmd], { writes: 'comment,merge', runner }), WriteShapeError);
    await assert.rejects(perform(['--class', 'approval', ...mergeCmd], { writes: 'approval,merge', runner }), WriteShapeError);
    await assert.rejects(perform(['--class', 'push', '--', 'git', 'push', '--force'], { writes: 'push', runner }), WriteShapeError);
    assert.equal(runner.calls.length, 0);
  });
});

describe('#78 ledger command line: bad input', () => {
  useStateDir();

  it('exits 2 for a missing option, an unknown command, and a path that could escape the state directory', async () => {
    assert.equal((await cli('should-post', '--provider', 'github', '--number', '12', '--kind', 'review', '--sha', SHA)).code, EXIT.USAGE);
    assert.equal((await cli('frobnicate')).code, EXIT.USAGE);
    const escape = await cli('show', '--provider', 'github', '--repo', '../../etc/passwd', '--number', '12');
    assert.equal(escape.code, EXIT.USAGE);
  });

  it('exits 2 for an unknown comment kind', async () => {
    assert.equal((await cli('should-post', ...PR, '--kind', 'made-up', '--sha', SHA)).code, EXIT.USAGE);
  });
});
