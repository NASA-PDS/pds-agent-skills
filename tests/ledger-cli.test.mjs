import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ScopeError } from '../static/marketplace/skills/triaging-open-prs/scripts/scope.mjs';
import { classify } from '../static/marketplace/skills/triaging-open-prs/scripts/triage-prs.mjs';
import { CliUsageError, EXIT, parseArgv, run } from '../static/marketplace/skills/triaging-open-prs/scripts/ledger-cli.mjs';
import {
  MergeGuardError, RESOLVE_THREAD_QUERY, UnknownWriteClassError, WriteShapeError,
} from '../static/marketplace/skills/triaging-open-prs/scripts/ledger.mjs';
import { NOW, OPTIONS, OWN, PRODUCTS_FIXTURE, SKILL_DIR, githubRecord, gitlabRecord } from './helpers.mjs';

const CLI = path.join(SKILL_DIR, 'scripts', 'ledger-cli.mjs');
const execFileAsync = promisify(execFile);
const SHA = '1111111111111111111111111111111111111111';
const NEW_SHA = '2222222222222222222222222222222222222222';
const PR = ['--provider', 'github', '--repo', 'example-org/example-app', '--number', '12'];
// The fixture PR is written by `alice-dev`. With `me: alice-dev` it is the user's own PR; with the default options it is
// someone else's, and a push to it needs a verifier verdict.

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
      process.execPath, [CLI, ...args],
      { env: { ...process.env, PR_SWARM_STATE_DIR: dir, PR_SWARM_PRODUCTS_FILE: PRODUCTS_FIXTURE, PR_SWARM_OWNERS: 'example-org' } },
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
    const file = await recordFile(classify(githubRecord('approvedClean'), OWN));
    const passed = ['--verifier-verdict', 'pass', '--verifier-head', SHA, '--verifier-pr', 'example-org/example-app#12'];
    assert.equal((await cli('guard-merge', '--record-file', file, ...passed, ...merge)).code, EXIT.OK);
  });

  it('rejects a pass that covers an earlier head, and a pass with no head', async () => {
    const file = await recordFile(classify(githubRecord('approvedClean'), OWN));
    const earlier = await cli('guard-merge', '--record-file', file, '--verifier-verdict', 'pass', '--verifier-head', NEW_SHA, '--verifier-pr', 'example-org/example-app#12', ...merge);
    assert.equal(earlier.code, EXIT.REJECTED);
    assert.match(earlier.stderr, /different commit/);
    assert.equal((await cli('guard-merge', '--record-file', file, '--verifier-verdict', 'pass', ...merge)).code, EXIT.REJECTED);
  });

  it('rejects a merge when the verifier verdict is missing or not pass', async () => {
    const file = await recordFile(classify(githubRecord('approvedClean'), OWN));
    assert.equal((await cli('guard-merge', '--record-file', file, ...merge)).code, EXIT.REJECTED);
    assert.equal((await cli('guard-merge', '--record-file', file, '--verifier-verdict', 'fix', ...merge)).code, EXIT.REJECTED);
  });

  it('rejects --admin with exit 11 and says why', async () => {
    const file = await recordFile(classify(githubRecord('approvedClean'), OWN));
    const result = await cli('guard-merge', '--record-file', file, '--verifier-verdict', 'pass', ...merge, '--admin');
    assert.equal(result.code, EXIT.REJECTED);
    assert.match(result.stderr, /--admin/);
  });

  it('rejects a PR whose route is not merge, even when it looks approved', async () => {
    const file = await recordFile(classify(githubRecord('approvedBlocked'), OWN));
    assert.equal((await cli('guard-merge', '--record-file', file, ...merge)).code, EXIT.REJECTED);
  });

  it('rejects a GitLab merge request', async () => {
    const file = await recordFile(classify(gitlabRecord(), OWN));
    assert.equal((await cli('guard-merge', '--record-file', file, ...merge)).code, EXIT.REJECTED);
  });

  it('rejects a command that is not gh pr merge', async () => {
    const file = await recordFile(classify(githubRecord('approvedClean'), OWN));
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
    env: {
      PR_SWARM_STATE_DIR: dir, PR_SWARM_PRODUCTS_FILE: PRODUCTS_FIXTURE, PR_SWARM_OWNERS: 'example-org', ...(writes === undefined ? {} : { PR_SWARM_WRITES: writes }),
    },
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
    const payload = path.join(dir, 'review.json');
    await writeFile(payload, JSON.stringify({ event: 'REQUEST_CHANGES', body: 'x' }));
    const reviewApi = ['--', 'gh', 'api', '--method', 'POST', 'repos/example-org/example-app/pulls/12/reviews', '--input', payload];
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
    await assert.rejects(perform(args, { writes: 'comment', runner }), (err) => err instanceof WriteShapeError || err instanceof ScopeError);
    assert.equal(runner.calls.length, 0);
  });

  it('does not let one enabled class run another', async () => {
    const runner = recordingRunner();
    const approval = ['--class', 'approval', ...PR, '--kind', 'approval', '--sha', SHA, ...approve];
    const result = await perform(approval, { writes: 'comment,review', runner });
    assert.equal(result.code, EXIT.DRY_RUN);
    assert.equal(runner.calls.length, 0);
    assert.equal((await perform(approval, { writes: 'approval', runner })).code, EXIT.OK);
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
    const file = await recordFile(classify(githubRecord('approvedClean'), OWN));
    const base = ['--class', 'merge', '--record-file', file, '--verifier-verdict', 'pass', '--verifier-head', SHA, '--verifier-pr', 'example-org/example-app#12', ...mergeCmd];
    assert.equal((await perform(base, { runner })).code, EXIT.DRY_RUN);
    assert.equal((await perform(base, { writes: 'comment', runner })).code, EXIT.DRY_RUN);
    assert.equal(runner.calls.length, 0);
    assert.equal((await perform(base, { writes: 'merge', runner })).code, EXIT.OK);
    assert.equal(runner.calls.length, 1);
  });

  it('merge: rejected without a passing verdict or for a different PR, and never reaches the runner', async () => {
    const runner = recordingRunner('merged');
    const file = await recordFile(classify(githubRecord('approvedClean'), OWN));
    const noVerdict = ['--class', 'merge', '--record-file', file, ...mergeCmd];
    const otherPr = ['--class', 'merge', '--record-file', file, '--verifier-verdict', 'pass', '--verifier-head', SHA, '--verifier-pr', 'example-org/example-app#12',
      '--', 'gh', 'pr', 'merge', '99', '--repo', 'example-org/example-app', '--squash'];
    const earlierHead = ['--class', 'merge', '--record-file', file, '--verifier-verdict', 'pass', '--verifier-head', NEW_SHA, '--verifier-pr', 'example-org/example-app#12', ...mergeCmd];
    await assert.rejects(perform(noVerdict, { writes: 'merge', runner }), MergeGuardError);
    await assert.rejects(perform(otherPr, { writes: 'merge', runner }), MergeGuardError);
    await assert.rejects(perform(earlierHead, { writes: 'merge', runner }), MergeGuardError);
    assert.equal(runner.calls.length, 0);
  });

  it('merge: re-checks the PR on fresh data first, and only when merge is enabled', async () => {
    const runner = recordingRunner('merged');
    const file = await recordFile(classify(githubRecord('approvedClean'), OWN));
    const args = ['--class', 'merge', '--record-file', file, '--verifier-verdict', 'pass', '--verifier-head', SHA, '--verifier-pr', 'example-org/example-app#12', ...mergeCmd];
    let refreshed = 0;
    const blockedNow = async () => {
      refreshed += 1;
      return classify(githubRecord('approvedBlocked'), OWN);
    };
    // A dry run reads nothing from the network.
    assert.equal((await perform(args, { runner, refresh: blockedNow })).code, EXIT.DRY_RUN);
    assert.equal(refreshed, 0);
    // The stored record says merge, but the PR is blocked now, so nothing runs.
    await assert.rejects(perform(args, { writes: 'merge', runner, refresh: blockedNow }), MergeGuardError);
    assert.equal(refreshed, 1);
    // The head moved since the verifier passed, so the verdict no longer applies.
    const moved = async () => ({ ...classify(githubRecord('approvedClean'), OWN), head: NEW_SHA });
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
    await assert.rejects(perform(['--class', 'review', ...PR, '--kind', 'review', '--sha', SHA, ...otherPr], { writes: 'review', runner }), WriteShapeError);
    assert.equal(runner.calls.length, 0);
    const shown = JSON.parse((await run(['show', ...PR], { env: { PR_SWARM_STATE_DIR: dir } })).out);
    assert.equal(shown.comments.length, 0, 'nothing was recorded for either PR');
  });

  it('refuses an approval that is not gh pr review --approve, and a review that is', async () => {
    const runner = recordingRunner();
    const review = (flag) => ['--', 'gh', 'pr', 'review', '12', '--repo', 'example-org/example-app', flag];
    const keyed = (writeClass) => ['--class', writeClass, ...PR, '--kind', writeClass, '--sha', SHA];
    await assert.rejects(perform([...keyed('approval'), ...review('--request-changes')], { writes: 'approval', runner }), WriteShapeError);
    await assert.rejects(perform([...keyed('review'), ...review('--approve')], { writes: 'review', runner }), WriteShapeError);
    assert.equal(runner.calls.length, 0);
  });

  it('refuses a merge-shaped command under any class but merge, and a command the class does not allow', async () => {
    const runner = recordingRunner();
    await assert.rejects(perform(['--class', 'comment', ...PR, '--kind', 'review', '--sha', SHA, ...mergeCmd], { writes: 'comment,merge', runner }), WriteShapeError);
    await assert.rejects(perform(['--class', 'approval', ...PR, '--kind', 'approval', '--sha', SHA, ...mergeCmd], { writes: 'approval,merge', runner }), WriteShapeError);
    await assert.rejects(perform(['--class', 'push', '--', 'git', 'push', '--force'], { writes: 'push', runner }), WriteShapeError);
    assert.equal(runner.calls.length, 0);
  });
});

describe('#78 ledger command line: records, verdict files, pushes, and thread resolution', () => {
  useStateDir();

  const mergeCmd = ['--', 'gh', 'pr', 'merge', '12', '--repo', 'example-org/example-app', '--squash'];
  const perform = (args, {
    writes, runner = async () => 'ok', refresh = async (record) => record, threadOwner = async () => ({ repo: 'example-org/example-app', number: 12 }),
    remoteUrl = async () => 'git@github.com:example-org/example-app.git',
  } = {}) => run(['perform', ...args], {
    env: {
      PR_SWARM_STATE_DIR: dir, PR_SWARM_PRODUCTS_FILE: PRODUCTS_FIXTURE, PR_SWARM_OWNERS: 'example-org', ...(writes === undefined ? {} : { PR_SWARM_WRITES: writes }),
    },
    runner,
    refresh,
    threadOwner,
    remoteUrl,
    now: () => NOW,
  });
  const verdictFile = async (extra = {}, name = 'verdict') => {
    const file = path.join(dir, `${name}.json`);
    await writeFile(file, JSON.stringify({
      pr: 'example-org/example-app#12', standardsVersion: '0.2.0', verdict: 'pass', headSha: SHA, findings: [], ...extra,
    }));
    return file;
  };
  /** The triage output file: a wrapper object holding every record, as `triage-prs.mjs --out` writes it. */
  const triageFile = async (...records) => {
    const file = path.join(dir, 'triage.json');
    await writeFile(file, JSON.stringify({ generatedAt: new Date(NOW).toISOString(), total: records.length, records }));
    return file;
  };

  it('picks the PR\'s record out of the triage output file with the locator, so the file can be passed as written', async () => {
    const other = { ...classify(githubRecord('approvedBlocked'), OWN), number: 99 };
    const file = await triageFile(other, classify(githubRecord('approvedClean'), OWN));
    const result = await cli('guard-merge', '--record-file', file, ...PR, '--verdict-file', await verdictFile(), ...mergeCmd);
    assert.equal(result.code, EXIT.OK, result.stderr);
  });

  it('says so when the triage file has no record for the PR, and when the locator is missing', async () => {
    const file = await triageFile(classify(githubRecord('approvedClean'), OWN));
    const verdict = await verdictFile();
    const missing = await cli('guard-merge', '--record-file', file, '--provider', 'github', '--repo', 'example-org/example-app',
      '--number', '77', '--verdict-file', verdict, ...mergeCmd);
    assert.equal(missing.code, EXIT.USAGE);
    assert.match(missing.stderr, /no record for example-org\/example-app#77/);
    const noLocator = await cli('guard-merge', '--record-file', file, '--verdict-file', verdict, ...mergeCmd);
    assert.equal(noLocator.code, EXIT.USAGE);
    assert.match(noLocator.stderr, /--provider is required/);
  });

  it('merges from the triage output file through perform, with a verdict file naming the head', async () => {
    const calls = [];
    const runner = async (invocation) => { calls.push(invocation); return 'merged'; };
    const file = await triageFile(classify(githubRecord('approvedClean'), OWN));
    const args = ['--class', 'merge', '--record-file', file, ...PR, '--verdict-file', await verdictFile(), ...mergeCmd];
    assert.equal((await perform(args, { writes: 'merge', runner })).code, EXIT.OK);
    assert.equal(calls.length, 1);
  });

  it('refuses a verdict file that is not a pass for the head, or that is malformed', async () => {
    const file = await recordFile(classify(githubRecord('approvedClean'), OWN));
    const base = ['guard-merge', '--record-file', file];
    const earlier = await cli(...base, '--verdict-file', await verdictFile({ headSha: NEW_SHA }), ...mergeCmd);
    assert.equal(earlier.code, EXIT.REJECTED);
    const hold = await cli(...base, '--verdict-file', await verdictFile({ verdict: 'hold', waitingFor: 'a library release' }), ...mergeCmd);
    assert.equal(hold.code, EXIT.REJECTED);
    const compound = await cli(...base, '--verdict-file',
      await verdictFile({ verdict: 'block', findings: [{ id: 'I2/I3', severity: 'BLOCK', evidence: 'x' }] }), ...mergeCmd);
    assert.equal(compound.code, EXIT.USAGE);
    assert.match(compound.stderr, /exactly one standard ID/);
    const both = await cli(...base, '--verdict-file', await verdictFile(), '--verifier-verdict', 'pass', ...mergeCmd);
    assert.equal(both.code, EXIT.USAGE);
  });

  it('pushes only to the PR branch: the record names it, and a push to main is refused even with push enabled', async () => {
    const calls = [];
    const runner = async (invocation) => { calls.push(invocation); return 'pushed'; };
    const file = await triageFile(classify(githubRecord('approvedClean'), OWN));
    const locator = ['--record-file', file, ...PR];
    const toBranch = ['--class', 'push', ...locator, '--', 'git', '-C', '/work/tree', 'push', 'origin', 'feature/retry-backoff'];
    const toMain = ['--class', 'push', ...locator, '--', 'git', '-C', '/work/tree', 'push', 'origin', 'main'];
    assert.equal((await perform(toBranch, { runner })).code, EXIT.DRY_RUN);
    assert.equal((await perform(toBranch, { writes: 'push', runner })).code, EXIT.OK);
    await assert.rejects(perform(toMain, { writes: 'push', runner }), WriteShapeError);
    await assert.rejects(perform(['--class', 'push', '--', 'git', 'push', 'origin', 'feature/retry-backoff'], { writes: 'push', runner }),
      /needs the PR record/);
    assert.equal(calls.length, 1);
  });

  it('refuses a push when origin in the worktree is not the PR repository, in a dry run too, and never runs it', async () => {
    const calls = [];
    const runner = async (invocation) => { calls.push(invocation); return 'pushed'; };
    const file = await recordFile(classify(githubRecord('approvedClean'), OWN));
    const push = ['--class', 'push', '--record-file', file, ...PR, '--', 'git', '-C', '/work/other', 'push', 'origin', 'feature/retry-backoff'];
    const looked = [];
    const remoteOf = (url) => async (directory) => { looked.push(directory); return url; };
    for (const url of ['git@github.com:example-org/other-app.git', 'https://github.com/evil/example-app', 'git@git.example.com:example-org/example-app.git']) {
      await assert.rejects(perform(push, { writes: 'push', runner, remoteUrl: remoteOf(url) }), /origin in the worktree is/, url);
      await assert.rejects(perform(push, { runner, remoteUrl: remoteOf(url) }), /origin in the worktree is/, `${url} in a dry run`);
    }
    assert.equal(calls.length, 0);
    assert.ok(looked.every((directory) => directory === '/work/other'), 'the remote is read in the worktree the push runs in');
    assert.equal((await perform(push, { writes: 'push', runner, remoteUrl: remoteOf('git@github.com:example-org/example-app.git') })).code, EXIT.OK);
    assert.equal(calls.length, 1);
  });

  it('refuses a push option that can push more than the one branch', async () => {
    const calls = [];
    const runner = async (invocation) => { calls.push(invocation); return 'pushed'; };
    const file = await recordFile(classify(githubRecord('approvedClean'), OWN));
    const withOption =(option) => ['--class', 'push', '--record-file', file, ...PR, '--', 'git', 'push', option, 'origin', 'feature/retry-backoff'];
    for (const option of ['--follow-tags', '--tags', '--all', '--no-verify']) {
      await assert.rejects(perform(withOption(option), { writes: 'push', runner }), WriteShapeError, option);
    }
    assert.equal((await perform(withOption('-u'), { writes: 'push', runner })).code, EXIT.OK);
    assert.equal(calls.length, 1);
  });

  it('pushes to someone else\'s PR only with a verifier verdict of pass or fix for its current head', async () => {
    const calls = [];
    const runner = async (invocation) => { calls.push(invocation); return 'pushed'; };
    const file = await recordFile(classify(githubRecord('approvedClean'), OPTIONS)); // someone else's PR
    const push = (...verdict) => ['--class', 'push', '--record-file', file, ...PR, ...verdict, '--', 'git', 'push', 'origin', 'feature/retry-backoff'];
    const fix = { verdict: 'fix', findings: [{ id: 'T1', severity: 'FIX', evidence: 'the title is vague' }] };
    const block = { verdict: 'block', findings: [{ id: 'E1', severity: 'BLOCK', evidence: 'no tests' }] };
    const hold = { verdict: 'hold', waitingFor: 'a library release' };
    assert.equal((await perform(push('--verdict-file', await verdictFile({}, 'pass')), { writes: 'push', runner })).code, EXIT.OK);
    assert.equal((await perform(push('--verdict-file', await verdictFile(fix, 'fix')), { writes: 'push', runner })).code, EXIT.OK);
    assert.equal(calls.length, 2);
    for (const [label, args, expected] of [
      ['no verdict at all', push(), /pass or fix for its current head, not none/],
      ['a block verdict', push('--verdict-file', await verdictFile(block, 'block')), /not block/],
      ['a hold verdict', push('--verdict-file', await verdictFile(hold, 'hold')), /not hold/],
      ['a verdict for an earlier commit', push('--verdict-file', await verdictFile({ headSha: NEW_SHA }, 'earlier')), /different commit/],
      ['a verdict written for another PR', push('--verdict-file', await verdictFile({ pr: 'example-org/example-app#13' }, 'other')), /is for example-org\/example-app#13/],
    ]) {
      await assert.rejects(perform(args, { writes: 'push', runner }), expected, label);
      await assert.rejects(perform(args, { runner }), expected, `${label} in a dry run`);
    }
    assert.equal(calls.length, 2, 'nothing else ran');
  });

  it('merges only with a verdict for this PR: a pass written for another PR is refused even on the same head commit', async () => {
    const calls = [];
    const runner = async (invocation) => { calls.push(invocation); return 'merged'; };
    const file = await recordFile(classify(githubRecord('approvedClean'), OWN));
    const forOther = await verdictFile({ pr: 'example-org/example-app#13' });
    await assert.rejects(perform(['--class', 'merge', '--record-file', file, '--verdict-file', forOther, ...mergeCmd], { writes: 'merge', runner }), /verdict is for example-org\/example-app#13/);
    const guard = await cli('guard-merge', '--record-file', file, '--verdict-file', forOther, ...mergeCmd);
    assert.equal(guard.code, EXIT.REJECTED);
    assert.match(guard.stderr, /verdict is for example-org\/example-app#13, not example-org\/example-app#12/);
    assert.equal(calls.length, 0);
    const missingPr = await verdictFile({ pr: undefined });
    assert.equal((await cli('guard-merge', '--record-file', file, '--verdict-file', missingPr, ...mergeCmd)).code, EXIT.USAGE);
    assert.equal((await cli('guard-merge', '--record-file', file, '--verdict-file', await verdictFile(), ...mergeCmd)).code, EXIT.OK);
  });

  it('resolves a review thread only with the exact mutation, and only as a review write', async () => {
    const calls = [];
    const runner = async (invocation) => { calls.push(invocation); return '{"data":{}}'; };
    const resolve = ['--', 'gh', 'api', 'graphql', '-f', `query=${RESOLVE_THREAD_QUERY}`, '-f', 'id=PRRT_kwDOabc'];
    assert.equal((await perform(['--class', 'review', ...PR, ...resolve], { runner })).code, EXIT.DRY_RUN);
    assert.equal((await perform(['--class', 'review', ...PR, ...resolve], { writes: 'review', runner })).code, EXIT.OK);
    await assert.rejects(perform(['--class', 'review', ...PR, '--kind', 'review', '--sha', SHA, '--', 'gh', 'api', 'graphql', '-f', 'query=query { viewer { login } }', '-f', 'id=x'],
      { writes: 'review', runner }), WriteShapeError);
    await assert.rejects(perform(['--class', 'approval', ...PR, ...resolve], { writes: 'approval', runner }), WriteShapeError);
    assert.equal(calls.length, 1);
  });

  it('refuses a gh command for a gitlab locator and a glab command for a github locator', async () => {
    const calls = [];
    const runner = async (invocation) => { calls.push(invocation); return 'ok'; };
    const asGitlab = ['--class', 'comment', '--provider', 'gitlab', '--repo', 'example-org/example-app', '--number', '12',
      '--kind', 'review', '--sha', SHA, '--', 'gh', 'pr', 'comment', '12', '--repo', 'example-org/example-app'];
    await assert.rejects(perform(asGitlab, { writes: 'comment', runner }), /gitlab pull request is acted on with glab, not gh/);
    const asGithub = ['--class', 'comment', ...PR, '--kind', 'review', '--sha', SHA,
      '--', 'glab', 'mr', 'note', '12', '-R', 'example-org/example-app', '-m', 'x'];
    await assert.rejects(perform(asGithub, { writes: 'comment', runner }), WriteShapeError);
    assert.equal(calls.length, 0);
  });
});

describe('#78 ledger command line: open questions and the run summary', () => {
  useStateDir();

  const run1 = (args, now = NOW) => run(args, { env: { PR_SWARM_STATE_DIR: dir }, now: () => now });

  it('numbers a question once and keeps the number: asking it again returns the same one', async () => {
    assert.equal((await run1(['question-add', '--key', 'icebox-policy', '--text', 'Is a PR on an icebox issue held?'])).out, 'asked: 1');
    assert.equal((await run1(['question-add', '--key', 'copilot-trailers', '--text', 'Do Copilot trailers count?'])).out, 'asked: 2');
    assert.equal((await run1(['question-add', '--key', 'icebox-policy', '--text', 'reworded'])).out, 'already open: 1');
    assert.equal((await run1(['question-add', '--key', 'third', '--text', 'A third question'])).out, 'asked: 3');
  });

  it('keeps the numbers across runs, closes an answered question, and never asks it again', async () => {
    await run1(['question-add', '--key', 'a', '--text', 'First']);
    await run1(['question-add', '--key', 'b', '--text', 'Second']);
    await run1(['question-answer', '--number', '1', '--answer', 'yes']);
    const open = JSON.parse((await run1(['question-list'])).out);
    assert.deepEqual(open.map((q) => q.number), [2]);
    assert.equal((await run1(['question-add', '--key', 'a', '--text', 'First'])).out, 'already answered: 1');
    assert.equal((await run1(['question-add', '--key', 'c', '--text', 'Third'])).out, 'asked: 3', 'numbers are never reused');
  });

  it('gives every question its own number when several runs add questions at the same time', async () => {
    const keys = Array.from({ length: 8 }, (_, i) => `question-${i}`);
    const outputs = await Promise.all(keys.map((key) => run1(['question-add', '--key', key, '--text', `Text ${key}`])));
    const numbers = outputs.map((o) => Number(o.out.split(': ')[1])).sort((a, b) => a - b);
    assert.deepEqual(numbers, [1, 2, 3, 4, 5, 6, 7, 8], 'no number is handed out twice and none is lost');
    const open = JSON.parse((await run1(['question-list'])).out);
    assert.equal(open.length, 8, 'no question overwrote another');
  });

  it('gives one number to the same question asked by several runs at once', async () => {
    const outputs = await Promise.all(Array.from({ length: 6 }, () => run1(['question-add', '--key', 'same', '--text', 'The same question'])));
    assert.equal(new Set(outputs.map((o) => o.out.split(': ')[1])).size, 1);
    assert.equal(outputs.filter((o) => o.out.startsWith('asked:')).length, 1, 'exactly one run created it');
    assert.equal(JSON.parse((await run1(['question-list'])).out).length, 1);
  });

  it('answers a question under the lock, so an answer and a new question do not overwrite each other', async () => {
    await run1(['question-add', '--key', 'a', '--text', 'First']);
    await Promise.all([
      run1(['question-answer', '--number', '1', '--answer', 'yes']),
      ...['b', 'c', 'd'].map((key) => run1(['question-add', '--key', key, '--text', `Question ${key}`])),
    ]);
    const open = JSON.parse((await run1(['question-list'])).out);
    assert.deepEqual(open.map((q) => q.key).sort(), ['b', 'c', 'd']);
    assert.deepEqual(open.map((q) => q.number).sort((a, b) => a - b), [2, 3, 4]);
  });

  it('rejects an answer for a question that does not exist and a question with no key or text', async () => {
    await assert.rejects(run1(['question-answer', '--number', '9', '--answer', 'x']), /no question number 9/);
    await assert.rejects(run1(['question-add', '--key', ' ', '--text', 'x']), /needs a key/);
    await assert.rejects(run1(['question-add', '--key', 'k', '--text', '']), /needs its text/);
  });

  it('writes the run summary to a timestamped file in the state directory and lists every open question', async () => {
    await run1(['question-add', '--key', 'a', '--text', 'Should drafts be nudged?', '--recommendation', 'yes', '--link', 'https://example.com/pr/1']);
    await run1(['question-add', '--key', 'b', '--text', 'Hold PRs on icebox issues?']);
    const input = path.join(dir, 'input.json');
    await writeFile(input, JSON.stringify({
      prs: [{ pr: 'example-org/example-app#12', route: 'merge', action: 'squash merge', status: 'proposed', reason: 'gate passes | all checks' }],
      blocked: [{ pr: 'example-org/example-app#13', reason: 'waiting for a library release' }],
    }));
    const { out } = await run1(['summary-write', '--input', input]);
    assert.match(out, /# PR swarm run summary/);
    assert.match(out, /\| example-org\/example-app#12 \| merge \| squash merge \| proposed \| gate passes \\\| all checks \|/);
    assert.match(out, /- example-org\/example-app#13: waiting for a library release/);
    assert.match(out, /1\. Should drafts be nudged\?\n {3}Recommended: yes\n {3}https:\/\/example\.com\/pr\/1/);
    assert.match(out, /2\. Hold PRs on icebox issues\?/);
    const saved = out.split('saved: ')[1].trim();
    assert.match(saved, /summary-20261208T000000Z\.md$/);
    assert.equal((await readFile(saved, 'utf8')).includes('## Questions for you'), true);
  });

  it('lists a question in every later summary until it is answered, with its original number', async () => {
    await run1(['question-add', '--key', 'a', '--text', 'First']);
    await run1(['question-add', '--key', 'b', '--text', 'Second']);
    const input = path.join(dir, 'input.json');
    await writeFile(input, JSON.stringify({ prs: [], blocked: [] }));
    const first = (await run1(['summary-write', '--input', input])).out;
    assert.match(first, /1\. First/);
    assert.match(first, /2\. Second/);
    await run1(['question-answer', '--number', '1', '--answer', 'ok']);
    const later = (await run1(['summary-write', '--input', input], NOW + 24 * 60 * 60 * 1000)).out;
    assert.doesNotMatch(later, /1\. First/);
    assert.match(later, /2\. Second/);
    assert.match(later, /Nothing\.\n/);
    assert.match(later, /Nothing is blocked\./);
  });

  it('shows "None." when no question is open', async () => {
    const input = path.join(dir, 'input.json');
    await writeFile(input, JSON.stringify({}));
    assert.match((await run1(['summary-write', '--input', input])).out, /## Questions for you\n\nNone\./);
  });
});

describe('#78 ledger command line: a review, an approval, and a thread reply are recorded and never repeated', () => {
  useStateDir();

  const perform = (args, {
    writes, runner, threadOwner = async () => ({ repo: 'example-org/example-app', number: 12 }),
    remoteUrl = async () => 'git@github.com:example-org/example-app.git',
  }) => run(['perform', ...args], {
    env: {
      PR_SWARM_STATE_DIR: dir, PR_SWARM_PRODUCTS_FILE: PRODUCTS_FIXTURE, PR_SWARM_OWNERS: 'example-org', ...(writes === undefined ? {} : { PR_SWARM_WRITES: writes }),
    },
    runner,
    refresh: async (record) => record,
    threadOwner,
    remoteUrl,
    now: () => NOW,
  });
  const recording = () => {
    const calls = [];
    const runner = async (invocation) => { calls.push(invocation); return 'https://example.com/posted/1'; };
    runner.calls = calls;
    return runner;
  };
  const approveCmd = ['--', 'gh', 'pr', 'review', '12', '--repo', 'example-org/example-app', '--approve'];
  const requestChangesCmd = ['--', 'gh', 'pr', 'review', '12', '--repo', 'example-org/example-app', '--request-changes'];
  const replyCmd = (commentId) => ['--', 'gh', 'api', '--method', 'POST',
    `repos/example-org/example-app/pulls/12/comments/${commentId}/replies`, '-f', 'body=Done in abc1234'];
  const resolveCmd = ['--', 'gh', 'api', 'graphql', '-f', `query=${RESOLVE_THREAD_QUERY}`, '-f', 'id=PRRT_kwDOabc'];

  it('refuses a review or an approval with no --kind and --sha, even when its class is enabled', async () => {
    const runner = recording();
    for (const [writeClass, command] of [['review', requestChangesCmd], ['approval', approveCmd]]) {
      await assert.rejects(perform(['--class', writeClass, ...command], { writes: writeClass, runner }), CliUsageError, writeClass);
      await assert.rejects(perform(['--class', writeClass, ...PR, ...command], { writes: writeClass, runner }), /needs --kind and --sha/, `${writeClass} with a locator only`);
    }
    assert.equal(runner.calls.length, 0);
  });

  it('posts an approval once per head commit and records it', async () => {
    const runner = recording();
    const args = ['--class', 'approval', ...PR, '--kind', 'approval', '--sha', SHA, ...approveCmd];
    assert.equal((await perform(args, { writes: 'approval', runner })).code, EXIT.OK);
    assert.equal((await perform(args, { writes: 'approval', runner })).code, EXIT.NO);
    assert.equal(runner.calls.length, 1);
    assert.deepEqual(JSON.parse((await cli('show', ...PR)).stdout).comments.map((c) => c.kind), ['approval']);
  });

  it('records a thread reply under the id of the last comment, so a retry replies once and a new comment earns a new reply', async () => {
    const runner = recording();
    const reply = (commentId) => ['--class', 'review', ...PR, '--kind', 'thread-reply', '--sha', String(commentId), ...replyCmd(commentId)];
    assert.equal((await perform(reply(4862672532), { writes: 'review', runner })).code, EXIT.OK);
    assert.equal((await perform(reply(4862672532), { writes: 'review', runner })).code, EXIT.NO, 'the retry does not reply again');
    assert.equal((await perform(reply(4862672609), { writes: 'review', runner })).code, EXIT.OK, 'another thread');
    assert.equal(runner.calls.length, 2);
    const kinds = JSON.parse((await cli('show', ...PR)).stdout).comments.map((c) => `${c.kind}:${c.sha}`);
    assert.deepEqual(kinds, ['thread-reply:4862672532', 'thread-reply:4862672609']);
  });

  it('lets the resolve-thread call run with no key, because resolving twice changes nothing', async () => {
    const runner = recording();
    assert.equal((await perform(['--class', 'review', ...PR, ...resolveCmd], { runner })).code, EXIT.DRY_RUN);
    assert.equal((await perform(['--class', 'review', ...PR, ...resolveCmd], { writes: 'review', runner })).code, EXIT.OK);
    assert.equal((await perform(['--class', 'review', ...PR, ...resolveCmd], { writes: 'review', runner })).code, EXIT.OK);
    assert.equal(runner.calls.length, 2);
  });

  it('resolves a thread only on the PR it belongs to: the locator is required and the owner is looked up', async () => {
    const runner = recording();
    const looked = [];
    const ownedBy = (repo, number) => async (id) => { looked.push(id); return { repo, number }; };
    await assert.rejects(perform(['--class', 'review', ...resolveCmd], { writes: 'review', runner }), /--provider is required/);
    await assert.rejects(perform(['--class', 'review', '--provider', 'gitlab', '--repo', 'example-org/example-app', '--number', '12', ...resolveCmd],
      { writes: 'review', runner }), /GitHub write/);
    await assert.rejects(perform(['--class', 'review', ...PR, ...resolveCmd], { writes: 'review', runner, threadOwner: ownedBy('example-org/other-app', 12) }),
      /belongs to example-org\/other-app#12, not example-org\/example-app#12/);
    await assert.rejects(perform(['--class', 'review', ...PR, ...resolveCmd], { writes: 'review', runner, threadOwner: ownedBy('example-org/example-app', 99) }),
      /belongs to example-org\/example-app#99/);
    await assert.rejects(perform(['--class', 'review', ...PR, ...resolveCmd], { writes: 'review', runner, threadOwner: async () => null }),
      /belongs to no pull request/);
    assert.equal(runner.calls.length, 0, 'a thread of another PR is never resolved');
    assert.deepEqual(looked, ['PRRT_kwDOabc', 'PRRT_kwDOabc']);
    assert.equal((await perform(['--class', 'review', ...PR, ...resolveCmd], { writes: 'review', runner, threadOwner: ownedBy('Example-Org/Example-App', 12) })).code, EXIT.OK);
    assert.equal(runner.calls.length, 1);
  });

  it('reads nothing from the network to check a thread in a dry run', async () => {
    const runner = recording();
    const threadOwner = async () => { throw new Error('the dry run must not look the thread up'); };
    assert.equal((await perform(['--class', 'review', ...PR, ...resolveCmd], { runner, threadOwner })).code, EXIT.DRY_RUN);
  });

  it('requires the PR locator for update-branch and checks the command acts on that PR', async () => {
    const runner = recording();
    const updateBranch = (number) => ['--', 'gh', 'pr', 'update-branch', String(number), '--repo', 'example-org/example-app'];
    await assert.rejects(perform(['--class', 'update-branch', ...updateBranch(12)], { writes: 'update-branch', runner }), /--provider is required/);
    await assert.rejects(perform(['--class', 'update-branch', ...PR, ...updateBranch(99)], { writes: 'update-branch', runner }), WriteShapeError);
    await assert.rejects(perform(['--class', 'update-branch', ...PR, '--', 'gh', 'pr', 'update-branch', '12', '--repo', 'example-org/other-app'],
      { writes: 'update-branch', runner }), WriteShapeError);
    assert.equal(runner.calls.length, 0);
    assert.equal((await perform(['--class', 'update-branch', ...PR, ...updateBranch(12)], { writes: 'update-branch', runner })).code, EXIT.OK);
    assert.equal(runner.calls.length, 1);
  });

  it('still lets push and merge run without a ledger key', async () => {
    const runner = recording();
    const file = await recordFile(classify(githubRecord('approvedClean'), OWN));
    const push = ['--class', 'push', '--record-file', file, ...PR, '--', 'git', 'push', 'origin', 'feature/retry-backoff'];
    assert.equal((await perform(push, { writes: 'push', runner })).code, EXIT.OK);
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
