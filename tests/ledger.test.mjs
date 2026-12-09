import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, mkdir, readFile, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { classify } from '../static/marketplace/skills/triaging-open-prs/scripts/triage-prs.mjs';
import {
  Ledger, LedgerError, MergeGuardError, UnknownWriteClassError, WRITE_CLASSES, WriteShapeError,
  assertCommandMatchesClass, assertTargetMatches, createWriteGate, guardMerge, ledgerPath, postComment, stateDir,
} from '../static/marketplace/skills/triaging-open-prs/scripts/ledger.mjs';
import { NOW, OPTIONS, githubRecord, gitlabRecord } from './helpers.mjs';

const SHA = '1111111111111111111111111111111111111111';
const NEW_SHA = '2222222222222222222222222222222222222222';
const REPO = 'example-org/example-app';

const mergeRecord = () => {
  const rec = classify(githubRecord('approvedClean'), OPTIONS);
  return { ...rec, verifierVerdict: 'pass', verifierHead: rec.head };
};
const mergeCommand = { command: 'gh', args: ['pr', 'merge', '12', '--repo', REPO, '--squash'] };
const commentCommand = { command: 'gh', args: ['pr', 'comment', '12', '--repo', REPO, '--body-file', '/tmp/body.md'] };
// One command each write class is allowed to run.
const COMMANDS_BY_CLASS = {
  comment: commentCommand,
  'update-branch': { command: 'gh', args: ['pr', 'update-branch', '12', '--repo', REPO] },
  push: { command: 'git', args: ['push', 'origin', 'feature/retry-backoff'] },
  review: { command: 'gh', args: ['pr', 'review', '12', '--repo', REPO, '--request-changes', '--body-file', '/tmp/body.md'] },
  approval: { command: 'gh', args: ['pr', 'review', '12', '--repo', REPO, '--approve', '--body-file', '/tmp/body.md'] },
  merge: mergeCommand,
};

function mockRunner(output = 'https://github.com/example-org/example-app/pull/12#issuecomment-1') {
  const calls = [];
  const runner = async (invocation) => {
    calls.push(invocation);
    return output;
  };
  runner.calls = calls;
  return runner;
}

let dir;

/** Give every test in the enclosing describe its own empty state directory. */
function useStateDir() {
  beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), 'pr-swarm-ledger-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
}

describe('#78 ledger file', () => {
  useStateDir();

  it('uses PR_SWARM_STATE_DIR, falling back to a directory under HOME', () => {
    assert.equal(stateDir({ PR_SWARM_STATE_DIR: '/state', HOME: '/home/u' }), '/state');
    assert.equal(stateDir({ HOME: '/home/u' }), path.join('/home/u', '.pr-swarm'));
  });

  it('stores one file per PR at <provider>/<owner>__<repo>/<number>.json', () => {
    assert.equal(ledgerPath('/s', 'github', REPO, 12), path.join('/s', 'github', 'example-org__example-app', '12.json'));
  });

  it('rejects a provider, repository, or number that could escape the state directory', () => {
    assert.throws(() => ledgerPath('/s', 'svn', REPO, 1), LedgerError);
    assert.throws(() => ledgerPath('/s', 'github', '../etc/passwd', 1), LedgerError);
    assert.throws(() => ledgerPath('/s', 'github', REPO, 0), LedgerError);
  });

  it('starts empty, saves, and loads back what was saved', async () => {
    const ledger = await Ledger.load({ dir, provider: 'github', repo: REPO, number: 12 });
    assert.equal(ledger.roundTrips, 0);
    ledger.recordRun({ sha: SHA, route: 'review', now: NOW });
    ledger.recordComment({ kind: 'review', sha: SHA, url: 'https://example.com/c/1', postedAt: new Date(NOW).toISOString() });
    ledger.completeRoundTrip();
    await ledger.save();

    const again = await Ledger.load({ dir, provider: 'github', repo: REPO, number: 12 });
    assert.equal(again.data.lastSeenSha, SHA);
    assert.equal(again.data.lastRoute, 'review');
    assert.equal(again.roundTrips, 1);
    assert.equal(again.data.comments.length, 1);
  });

  it('keeps the review cursor apart from the triage cursor', async () => {
    const ledger = await Ledger.load({ dir, provider: 'github', repo: REPO, number: 12 });
    assert.equal(ledger.data.lastReviewedSha, null);
    ledger.recordRun({ sha: SHA, route: 'review', now: NOW });
    assert.equal(ledger.data.lastSeenSha, SHA);
    assert.equal(ledger.data.lastReviewedSha, null, 'a triage run is not a review');
    ledger.recordReview(NEW_SHA);
    ledger.recordRun({ sha: SHA, route: 'review', now: NOW });
    assert.equal(ledger.data.lastReviewedSha, NEW_SHA, 'a later triage run leaves the review cursor alone');
    await ledger.save();
    const again = await Ledger.load({ dir, provider: 'github', repo: REPO, number: 12 });
    assert.equal(again.data.lastReviewedSha, NEW_SHA);
  });

  it('refuses a ledger that is not valid JSON or has an unknown comment kind', async () => {
    const file = ledgerPath(dir, 'github', REPO, 12);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, '{not json');
    await assert.rejects(Ledger.load({ dir, provider: 'github', repo: REPO, number: 12 }), LedgerError);
    await writeFile(file, JSON.stringify({ comments: [{ kind: 'shout', sha: SHA }] }));
    await assert.rejects(Ledger.load({ dir, provider: 'github', repo: REPO, number: 12 }), LedgerError);
  });
});

describe('#78 a comment is never posted twice', () => {
  useStateDir();

  it('allows a kind once per commit and again for a new commit', async () => {
    const ledger = await Ledger.load({ dir, provider: 'github', repo: REPO, number: 12 });
    assert.equal(ledger.shouldPost('ping-author', SHA), true);
    ledger.recordComment({ kind: 'ping-author', sha: SHA, url: null, postedAt: new Date(NOW).toISOString() });
    assert.equal(ledger.shouldPost('ping-author', SHA), false);
    assert.equal(ledger.shouldPost('ping-author', NEW_SHA), true);
    assert.equal(ledger.shouldPost('review', SHA), true);
  });

  it('nudges again only after new activity following the last nudge', async () => {
    const ledger = await Ledger.load({ dir, provider: 'github', repo: REPO, number: 12 });
    assert.equal(ledger.shouldNudge('2026-11-01T00:00:00Z'), true);
    ledger.recordComment({ kind: 'stale-nudge', sha: SHA, url: null, postedAt: '2026-12-01T00:00:00Z' });
    assert.equal(ledger.shouldNudge('2026-11-01T00:00:00Z'), false);
    assert.equal(ledger.shouldNudge('2026-12-05T00:00:00Z'), true);
  });

  it('posts a stale nudge again only after activity newer than the last nudge, and the nudge itself is not activity', async () => {
    const runner = mockRunner();
    const gate = createWriteGate({ enabled: ['comment'], runner });
    const nudge = async (activityAt, completedAt) => {
      const ledger = await Ledger.load({ dir, provider: 'github', repo: REPO, number: 12 });
      return postComment({
        gate, ledger, kind: 'stale-nudge', sha: SHA, invocation: commentCommand, record: mergeRecord(),
        now: NOW, activityAt, completedAt: () => completedAt,
      });
    };
    const first = await nudge('2026-11-01T00:00:00Z', NOW);
    // The head commit is unchanged. The nudge's own comment moves the PR's updatedAt to just before the post finished.
    const rerun = await nudge(new Date(NOW - 1000).toISOString(), NOW + 60000);
    const afterComment = await nudge(new Date(NOW + 3600000).toISOString(), NOW + 3700000);
    assert.equal(first.executed, true);
    assert.equal(rerun.skipped, 'already-posted');
    assert.equal(afterComment.executed, true, 'new activity on the same head commit earns another nudge');
    assert.equal(runner.calls.length, 2);
    const saved = JSON.parse(await readFile(ledgerPath(dir, 'github', REPO, 12), 'utf8'));
    assert.deepEqual(saved.comments.map((c) => c.postedAt), [new Date(NOW).toISOString(), new Date(NOW + 3700000).toISOString()]);
  });

  it('refuses a stale nudge with no activity time, and posts nothing', async () => {
    const runner = mockRunner();
    const gate = createWriteGate({ enabled: ['comment'], runner });
    const ledger = await Ledger.load({ dir, provider: 'github', repo: REPO, number: 12 });
    const args = { gate, ledger, kind: 'stale-nudge', sha: SHA, invocation: commentCommand, record: mergeRecord(), now: NOW };
    await assert.rejects(postComment(args), LedgerError);
    await assert.rejects(postComment({ ...args, activityAt: 'not a time' }), LedgerError);
    assert.equal(runner.calls.length, 0);
  });

  it('posts once and skips the identical rerun', async () => {
    const runner = mockRunner();
    const gate = createWriteGate({ enabled: ['comment'], runner });
    const post = async () => {
      const ledger = await Ledger.load({ dir, provider: 'github', repo: REPO, number: 12 });
      return postComment({ gate, ledger, kind: 'ping-author', sha: SHA, invocation: commentCommand, record: mergeRecord(), now: NOW });
    };
    const first = await post();
    const second = await post();
    assert.equal(first.executed, true);
    assert.equal(second.executed, false);
    assert.equal(second.skipped, 'already-posted');
    assert.equal(runner.calls.length, 1);
    const saved = JSON.parse(await readFile(ledgerPath(dir, 'github', REPO, 12), 'utf8'));
    assert.equal(saved.comments.length, 1);
    assert.match(saved.comments[0].url, /issuecomment-1/);
  });

  it('posts once when several runs race on the same PR', async () => {
    const runner = mockRunner();
    const gate = createWriteGate({ enabled: ['comment'], runner });
    const post = async () => {
      const ledger = await Ledger.load({ dir, provider: 'github', repo: REPO, number: 12 });
      return postComment({ gate, ledger, kind: 'ping-author', sha: SHA, invocation: commentCommand, record: mergeRecord(), now: NOW });
    };
    const outcomes = await Promise.all([post(), post(), post(), post()]);
    assert.equal(runner.calls.length, 1);
    assert.equal(outcomes.filter((o) => o.executed).length, 1);
    assert.equal(outcomes.filter((o) => o.skipped === 'already-posted').length, 3);
    const saved = JSON.parse(await readFile(ledgerPath(dir, 'github', REPO, 12), 'utf8'));
    assert.equal(saved.comments.length, 1);
  });

  it('takes over a lock left behind by a crashed run, and releases its own lock', async () => {
    const ledger = await Ledger.load({ dir, provider: 'github', repo: REPO, number: 12 });
    const lock = `${ledgerPath(dir, 'github', REPO, 12)}.lock`;
    await mkdir(path.dirname(lock), { recursive: true });
    await writeFile(lock, '');
    const longAgo = new Date(NOW - 60 * 60 * 1000);
    await utimes(lock, longAgo, longAgo);
    const runner = mockRunner();
    const gate = createWriteGate({ enabled: ['comment'], runner });
    const outcome = await postComment({ gate, ledger, kind: 'ping-author', sha: SHA, invocation: commentCommand, record: mergeRecord(), now: NOW });
    assert.equal(outcome.executed, true);
    await assert.rejects(readFile(lock), { code: 'ENOENT' });
  });

  it('does not record anything in a dry run, so the real run can still post', async () => {
    const runner = mockRunner();
    const dry = createWriteGate({ enabled: [], runner });
    const ledger = await Ledger.load({ dir, provider: 'github', repo: REPO, number: 12 });
    const outcome = await postComment({ gate: dry, ledger, kind: 'ping-author', sha: SHA, invocation: commentCommand, record: mergeRecord(), now: NOW });
    assert.equal(outcome.dryRun, true);
    assert.equal(ledger.data.comments.length, 0);
    assert.equal(runner.calls.length, 0);
  });
});

describe('#78 dry run makes no writes', () => {
  for (const writeClass of WRITE_CLASSES) {
    it(`never calls the runner for ${writeClass} when it is not enabled`, async () => {
      const runner = mockRunner();
      const gate = createWriteGate({ enabled: [], runner });
      const outcome = await gate.perform(writeClass, COMMANDS_BY_CLASS[writeClass], mergeRecord());
      assert.equal(outcome.dryRun, true);
      assert.equal(outcome.executed, false);
      assert.equal(runner.calls.length, 0);
    });
  }

  it('enabling one write class does not enable the others', async () => {
    const runner = mockRunner();
    const gate = createWriteGate({ enabled: ['comment'], runner });
    await gate.perform('comment', commentCommand, mergeRecord());
    await gate.perform('merge', mergeCommand, mergeRecord());
    await gate.perform('approval', COMMANDS_BY_CLASS.approval, mergeRecord());
    assert.equal(runner.calls.length, 1);
  });

  it('runs a command only as the class that allows it', async () => {
    const runner = mockRunner();
    const gate = createWriteGate({ enabled: WRITE_CLASSES, runner });
    for (const writeClass of WRITE_CLASSES) {
      const outcome = await gate.perform(writeClass, COMMANDS_BY_CLASS[writeClass], mergeRecord());
      assert.equal(outcome.executed, true, writeClass);
    }
    assert.equal(runner.calls.length, WRITE_CLASSES.length);
  });

  it('rejects a command that belongs to another class, even with every class enabled', async () => {
    const runner = mockRunner();
    const gate = createWriteGate({ enabled: WRITE_CLASSES, runner });
    for (const writeClass of WRITE_CLASSES.filter((c) => c !== 'comment')) {
      await assert.rejects(gate.perform(writeClass, COMMANDS_BY_CLASS.comment, mergeRecord()), WriteShapeError, writeClass);
    }
    await assert.rejects(gate.perform('comment', COMMANDS_BY_CLASS.push, mergeRecord()), WriteShapeError);
    assert.equal(runner.calls.length, 0);
  });

  it('checks the command in a dry run too, so a bad command is caught before anyone enables the class', async () => {
    const runner = mockRunner();
    const gate = createWriteGate({ enabled: [], runner });
    await assert.rejects(gate.perform('comment', mergeCommand, mergeRecord()), WriteShapeError);
    assert.equal(runner.calls.length, 0);
  });

  it('rejects an unknown write class', async () => {
    assert.throws(() => createWriteGate({ enabled: ['delete-branch'], runner: mockRunner() }), UnknownWriteClassError);
    await assert.rejects(createWriteGate({ runner: mockRunner() }).perform('delete-branch', commentCommand, {}), UnknownWriteClassError);
  });
});

describe('#78 merge guard', () => {
  it('allows a plain squash merge of a record routed to merge', () => {
    assert.doesNotThrow(() => guardMerge(mergeCommand, mergeRecord()));
  });

  it('rejects --admin in any position', () => {
    for (const args of [[...mergeCommand.args, '--admin'], ['--admin', ...mergeCommand.args], [...mergeCommand.args, '--admin=true']]) {
      assert.throws(() => guardMerge({ command: 'gh', args }, mergeRecord()), MergeGuardError);
    }
  });

  it('rejects --admin through the gate even when the merge class is enabled', async () => {
    const runner = mockRunner();
    const gate = createWriteGate({ enabled: WRITE_CLASSES, runner });
    await assert.rejects(gate.perform('merge', { command: 'gh', args: [...mergeCommand.args, '--admin'] }, mergeRecord()), MergeGuardError);
    await assert.rejects(gate.perform('comment', { command: 'gh', args: [...commentCommand.args, '--admin'] }, mergeRecord()), MergeGuardError);
    assert.equal(runner.calls.length, 0);
  });

  it('requires the verdict to name the current head, so a pass from an earlier commit cannot be reused', () => {
    const record = mergeRecord();
    for (const verifierHead of [undefined, '', NEW_SHA]) {
      assert.throws(() => guardMerge(mergeCommand, { ...record, verifierHead }), MergeGuardError, String(verifierHead));
    }
    assert.doesNotThrow(() => guardMerge(mergeCommand, { ...record, verifierHead: record.head }));
  });

  it('requires a passing verifier verdict for the current head', () => {
    for (const verifierVerdict of [undefined, 'fix', 'block', 'PASS']) {
      assert.throws(() => guardMerge(mergeCommand, { ...mergeRecord(), verifierVerdict }), MergeGuardError, String(verifierVerdict));
    }
  });

  it('rejects a merge command that targets a different PR, repository, or form than the record', () => {
    const record = mergeRecord();
    const other = [
      ['pr', 'merge', '13', '--repo', REPO, '--squash'],
      ['pr', 'merge', '12', '--repo', 'example-org/other-app', '--squash'],
      ['pr', 'merge', '12', '--repo', REPO],
      ['pr', 'merge', '12', '--repo', REPO, '--merge'],
      ['pr', 'merge', '12', '--repo', REPO, '--squash', '--auto'],
    ];
    for (const args of other) assert.throws(() => guardMerge({ command: 'gh', args }, record), MergeGuardError, args.join(' '));
  });

  it('rejects anything other than gh pr merge', () => {
    assert.throws(() => guardMerge({ command: 'gh', args: ['api', '-X', 'PUT', 'repos/x/y/pulls/1/merge'] }, mergeRecord()), MergeGuardError);
    assert.throws(() => guardMerge({ command: 'glab', args: ['mr', 'merge', '5'] }, mergeRecord()), MergeGuardError);
  });

  it('never lets a release PR reach a merge call', async () => {
    const runner = mockRunner();
    const gate = createWriteGate({ enabled: ['merge'], runner });
    const release = classify(githubRecord('releaseByTitle'), OPTIONS);
    await assert.rejects(gate.perform('merge', mergeCommand, release), MergeGuardError);
    assert.equal(runner.calls.length, 0);
  });

  it('never lets an infrastructure repository PR reach a merge call', async () => {
    const runner = mockRunner();
    const gate = createWriteGate({ enabled: ['merge'], runner });
    const infra = classify(githubRecord('approvedClean', 'example-org/example-infra'), OPTIONS);
    await assert.rejects(gate.perform('merge', mergeCommand, infra), MergeGuardError);
    assert.equal(runner.calls.length, 0);
  });

  it('never lets a GitLab merge request reach a merge call', async () => {
    const runner = mockRunner();
    const gate = createWriteGate({ enabled: ['merge'], runner });
    const mr = classify(gitlabRecord(), OPTIONS);
    // glab mr merge is not a command the merge class allows at all; gh pr merge on a GitLab record fails the guard.
    await assert.rejects(gate.perform('merge', { command: 'glab', args: ['mr', 'merge', '5'] }, mr), WriteShapeError);
    await assert.rejects(gate.perform('merge', mergeCommand, mr), MergeGuardError);
    assert.equal(runner.calls.length, 0);
  });

  it('never merges a PR whose route is not merge, even when it looks approved', async () => {
    const runner = mockRunner();
    const gate = createWriteGate({ enabled: ['merge'], runner });
    for (const name of ['approvedBlocked', 'approvedUnknown', 'staleApproval', 'behindBase', 'failingChecks']) {
      await assert.rejects(gate.perform('merge', mergeCommand, classify(githubRecord(name), OPTIONS)), MergeGuardError, name);
    }
    assert.equal(runner.calls.length, 0);
  });

  it('runs the merge command for a record that passes the guard', async () => {
    const runner = mockRunner('merged');
    const gate = createWriteGate({ enabled: ['merge'], runner });
    const outcome = await gate.perform('merge', mergeCommand, mergeRecord());
    assert.equal(outcome.executed, true);
    assert.deepEqual(runner.calls, [mergeCommand]);
  });
});

describe('#78 each write class runs only its own commands', () => {
  const run = (writeClass, command, ...args) => assertCommandMatchesClass(writeClass, { command, args });

  it('never lets a push force, delete, or rewrite history', () => {
    assert.doesNotThrow(() => run('push', 'git', 'push', 'origin', 'feature/x'));
    for (const flag of ['--force', '-f', '--force-with-lease', '--delete', '-d', '+feature/x:feature/x']) {
      assert.throws(() => run('push', 'git', 'push', 'origin', flag), WriteShapeError, flag);
    }
  });

  it('rejects the other ways a push deletes or overwrites a remote ref', () => {
    for (const arg of [':feature/x', '--prune', '--mirror', '--delete', '+HEAD:feature/x']) {
      assert.throws(() => run('push', 'git', 'push', 'origin', arg), WriteShapeError, arg);
    }
    assert.doesNotThrow(() => run('push', 'git', 'push', 'origin', 'HEAD:feature/x'));
  });

  it('keeps approving separate from reviewing: --approve only under approval, never under review', () => {
    const base = ['pr', 'review', '12', '--repo', REPO];
    assert.doesNotThrow(() => run('approval', 'gh', ...base, '--approve', '--body-file', '/tmp/b.md'));
    assert.doesNotThrow(() => run('approval', 'gh', ...base, '-a'));
    for (const flag of ['--request-changes', '--comment']) {
      assert.throws(() => run('approval', 'gh', ...base, flag), WriteShapeError, `approval ${flag}`);
    }
    assert.throws(() => run('approval', 'gh', ...base, '--approve', '--comment'), WriteShapeError);
    assert.throws(() => run('review', 'gh', ...base, '--approve'), WriteShapeError);
    assert.throws(() => run('review', 'gh', ...base, '-a'), WriteShapeError);
    assert.doesNotThrow(() => run('review', 'gh', ...base, '--request-changes', '--body-file', '/tmp/b.md'));
    assert.doesNotThrow(() => run('approval', 'glab', 'mr', 'approve', '5'));
  });

  it('lets gh api use POST only', () => {
    const path = 'repos/example-org/example-app/pulls/12/comments';
    for (const method of [['--method', 'POST'], ['-X', 'POST'], ['--method=post'], ['-XPOST']]) {
      assert.doesNotThrow(() => run('review', 'gh', 'api', path, ...method), method.join(' '));
    }
    for (const method of [['--method', 'DELETE'], ['-X', 'PATCH'], ['--method=PUT'], ['-XDELETE']]) {
      assert.throws(() => run('review', 'gh', 'api', path, ...method), WriteShapeError, method.join(' '));
    }
  });

  it('treats git -C <dir> push as git push', () => {
    assert.doesNotThrow(() => run('push', 'git', '-C', '/work/tree', 'push', 'origin', 'feature/x'));
    assert.throws(() => run('push', 'git', '-C', '/work/tree', 'push', '--force'), WriteShapeError);
    assert.throws(() => run('push', 'git', '-C', '/work/tree', 'reset', '--hard'), WriteShapeError);
  });

  it('lets gh api post only to a pull request review or review comment', () => {
    assert.doesNotThrow(() => run('review', 'gh', 'api', 'repos/example-org/example-app/pulls/12/reviews', '--method', 'POST'));
    assert.doesNotThrow(() => run('review', 'gh', 'api', 'repos/example-org/example-app/pulls/12/comments'));
    for (const path of ['repos/example-org/example-app/issues/12', 'repos/example-org/example-app/pulls/12', 'user', 'graphql']) {
      assert.throws(() => run('review', 'gh', 'api', path), WriteShapeError, path);
    }
  });

  it('requires a command to act on the PR the locator names', () => {
    const locator = { repo: REPO, number: 12 };
    const target = (command, ...args) => assertTargetMatches({ command, args }, locator, { gitlabHost: 'git.example.com' });
    assert.doesNotThrow(() => target('gh', 'pr', 'comment', '12', '--repo', REPO, '--body-file', '/tmp/b.md'));
    assert.doesNotThrow(() => target('gh', 'pr', 'review', '12', `--repo=${REPO}`, '--approve'));
    assert.doesNotThrow(() => target('glab', 'mr', 'note', '12', '-R', `git.example.com/${REPO}`, '-m', 'x'));
    assert.doesNotThrow(() => target('gh', 'api', `repos/${REPO}/pulls/12/reviews`, '--method', 'POST'));
    assert.throws(() => target('gh', 'pr', 'comment', '99', '--repo', REPO), WriteShapeError, 'other number');
    assert.throws(() => target('gh', 'pr', 'comment', '12', '--repo', 'example-org/other-app'), WriteShapeError, 'other repo');
    assert.throws(() => target('gh', 'api', `repos/${REPO}/pulls/99/reviews`), WriteShapeError, 'other API number');
    assert.throws(() => target('gh', 'pr', 'comment', '--repo', REPO), WriteShapeError, 'no number');
    assert.throws(() => target('gh', 'pr', 'comment', '12'), WriteShapeError, 'no repository');
  });

  it('requires the exact repository: a longer path that merely ends with it is another repository', () => {
    const locator = { repo: REPO, number: 12 };
    const target = (repo, gitlabHost) => assertTargetMatches(
      { command: 'gh', args: ['pr', 'comment', '12', '--repo', repo] }, locator, { gitlabHost });
    assert.throws(() => target(`evil/${REPO}`), WriteShapeError, 'an extra leading path segment');
    assert.throws(() => target(`git.example.com/${REPO}`), WriteShapeError, 'a host that is not configured');
    assert.throws(() => target(`git.other.com/${REPO}`, 'git.example.com'), WriteShapeError, 'a different host');
    assert.throws(() => target(`git.example.com/evil/${REPO}`, 'git.example.com'), WriteShapeError, 'a configured host with an extra segment');
    assert.doesNotThrow(() => target(`git.example.com/${REPO}`, 'git.example.com'));
    assert.doesNotThrow(() => target(`https://github.com/${REPO}.git`));
    assert.doesNotThrow(() => target(REPO.toUpperCase()));
  });

  it('catches a merge spelled as an API call, a glab command, or under another class', () => {
    assert.throws(() => run('review', 'gh', 'api', '-X', 'PUT', 'repos/example-org/example-app/pulls/12/merge'), WriteShapeError);
    assert.throws(() => run('comment', 'glab', 'mr', 'merge', '5'), WriteShapeError);
    assert.throws(() => run('approval', 'gh', 'pr', 'merge', '12', '--repo', REPO, '--squash'), WriteShapeError);
    assert.doesNotThrow(() => run('merge', 'gh', 'pr', 'merge', '12', '--repo', REPO, '--squash'));
  });
});
