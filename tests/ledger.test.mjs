import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, mkdir, readFile, utimes, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { classify } from '../static/marketplace/skills/triaging-open-prs/scripts/triage-prs.mjs';
import {
  Ledger, LedgerError, MergeGuardError, RESOLVE_THREAD_QUERY, UnknownWriteClassError, WRITE_CLASSES, WriteShapeError,
  assertCommandMatchesClass, assertPushRemote, assertPushTarget, assertTargetMatches, createWriteGate, guardMerge, ledgerPath,
  parseRemoteUrl, postComment, pushDirectory, reclaimStaleLock, stateDir, validateVerdict,
} from '../static/marketplace/skills/triaging-open-prs/scripts/ledger.mjs';
import { LockLostError, renewFileLock, withFileLock } from '../static/marketplace/skills/triaging-open-prs/scripts/file-lock.mjs';
import { NOW, OPTIONS, OWN, githubRecord, gitlabRecord } from './helpers.mjs';

const SHA = '1111111111111111111111111111111111111111';
const NEW_SHA = '2222222222222222222222222222222222222222';
const REPO = 'example-org/example-app';

const mergeRecord = () => {
  const rec = classify(githubRecord('approvedClean'), OWN);
  return { ...rec, verifierVerdict: 'pass', verifierHead: rec.head, verifierPr: 'example-org/example-app#12' };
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

  it('stores one file per PR at <provider>/<url-encoded owner/repo>/<number>.json', () => {
    assert.equal(ledgerPath('/s', 'github', REPO, 12), path.join('/s', 'github', 'example-org%2Fexample-app', '12.json'));
  });

  it('gives two repositories that differ only in where an underscore pair sits two different ledgers', () => {
    // Replacing "/" with "__" would map both of these to the same directory.
    const a = ledgerPath('/s', 'github', 'a/b__c', 1);
    const b = ledgerPath('/s', 'github', 'a__b/c', 1);
    assert.notEqual(a, b);
    assert.equal(path.dirname(path.dirname(a)), path.dirname(path.dirname(b)), 'both stay inside the provider directory');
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
    const release = classify(githubRecord('releaseByTitle'), OWN);
    await assert.rejects(gate.perform('merge', mergeCommand, release), MergeGuardError);
    assert.equal(runner.calls.length, 0);
  });

  it('never lets an infrastructure repository PR reach a merge call', async () => {
    const runner = mockRunner();
    const gate = createWriteGate({ enabled: ['merge'], runner });
    const infra = classify(githubRecord('approvedClean', 'example-org/example-infra'), OWN);
    await assert.rejects(gate.perform('merge', mergeCommand, infra), MergeGuardError);
    assert.equal(runner.calls.length, 0);
  });

  it('never lets a GitLab merge request reach a merge call', async () => {
    const runner = mockRunner();
    const gate = createWriteGate({ enabled: ['merge'], runner });
    const mr = classify(gitlabRecord(), OWN);
    // glab mr merge is not a command the merge class allows at all; gh pr merge on a GitLab record fails the guard.
    await assert.rejects(gate.perform('merge', { command: 'glab', args: ['mr', 'merge', '5'] }, mr), WriteShapeError);
    await assert.rejects(gate.perform('merge', mergeCommand, mr), MergeGuardError);
    assert.equal(runner.calls.length, 0);
  });

  it('never merges a PR whose route is not merge, even when it looks approved', async () => {
    const runner = mockRunner();
    const gate = createWriteGate({ enabled: ['merge'], runner });
    for (const name of ['approvedBlocked', 'approvedUnknown', 'staleApproval', 'behindBase', 'failingChecks']) {
      await assert.rejects(gate.perform('merge', mergeCommand, classify(githubRecord(name), OWN)), MergeGuardError, name);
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

  it('requires the POST to be explicit: a gh api call with no method is a read', () => {
    const reviews = 'repos/example-org/example-app/pulls/12/reviews';
    const comments = 'repos/example-org/example-app/pulls/12/comments';
    for (const args of [['api', reviews], ['api', comments], ['api', comments, '--input', '/tmp/x.json'], ['api', comments, '-f', 'body=x']]) {
      assert.throws(() => run('review', 'gh', ...args), /explicit --method POST/, args.join(' '));
    }
    assert.doesNotThrow(() => run('review', 'gh', 'api', '--method', 'POST', comments, '--input', '/tmp/x.json'));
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
    assert.doesNotThrow(() => run('review', 'gh', 'api', '--method', 'POST', 'repos/example-org/example-app/pulls/12/comments'));
    for (const path of ['repos/example-org/example-app/issues/12', 'repos/example-org/example-app/pulls/12', 'user', 'graphql']) {
      assert.throws(() => run('review', 'gh', 'api', path), WriteShapeError, path);
    }
  });

  it('reads the endpoint the way gh does: a review-shaped value anywhere else does not count', () => {
    const reviews = `repos/${REPO}/pulls/12/reviews`;
    const other = `repos/${REPO}/issues/12/comments`;
    // The review path is a form field, a header value, or a file name; the endpoint gh would POST to is another one.
    assert.throws(() => run('review', 'gh', 'api', '--method', 'POST', '-f', `note=${reviews}`, other), /exactly one endpoint/);
    assert.throws(() => run('review', 'gh', 'api', '--method', 'POST', '--input', reviews, 'user'), WriteShapeError);
    assert.throws(() => run('review', 'gh', 'api', '--method', 'POST', '--jq', reviews, other), WriteShapeError);
    // Two endpoints: gh would use the first, so the check names exactly one.
    assert.throws(() => run('review', 'gh', 'api', '--method', 'POST', reviews, other), /exactly one endpoint/);
    assert.throws(() => run('review', 'gh', 'api', '--method', 'POST'), /exactly one endpoint/);
  });

  it('rejects every gh api option a swarm write has no use for', () => {
    const reviews = `repos/${REPO}/pulls/12/reviews`;
    for (const extra of [
      ['--hostname', 'ghe.example.com'], ['--hostname=ghe.example.com'], ['-H', 'X-HTTP-Method-Override: DELETE'],
      ['--header', 'Accept: x'], ['--paginate'], ['--cache', '1h'], ['-p', 'x'], ['-t', '{{.}}'], ['--template', '{{.}}'], ['--verbose'],
    ]) {
      assert.throws(() => run('review', 'gh', 'api', '--method', 'POST', reviews, ...extra), WriteShapeError, extra.join(' '));
    }
    for (const [flag, value] of [['-f', 'body=x'], ['-F', 'body=@/tmp/b.md'], ['--raw-field', 'body=x'], ['--field', 'body=x'], ['--jq', '.id']]) {
      assert.doesNotThrow(() => run('review', 'gh', 'api', '--method', 'POST', reviews, flag, value), flag);
    }
    assert.doesNotThrow(() => run('review', 'gh', 'api', '-XPOST', reviews, '-fbody=x', '--silent'));
    assert.doesNotThrow(() => run('review', 'gh', 'api', '--method=POST', reviews, '--input', '/tmp/review.json'));
  });

  it('takes the PR a gh api call acts on from its endpoint, not from another argument', () => {
    const locator = { repo: REPO, number: 12 };
    const target = (...args) => assertTargetMatches({ command: 'gh', args: ['api', ...args] }, locator, {});
    const mine = `repos/${REPO}/pulls/12/reviews`;
    assert.doesNotThrow(() => target('--method', 'POST', mine));
    // The locator's review path is in a field, but the endpoint is another PR in another repository.
    assert.throws(() => target('--method', 'POST', '-f', `path=${mine}`, 'repos/example-org/other-app/pulls/12/reviews'), WriteShapeError);
    assert.throws(() => target('--method', 'POST', '--hostname', 'ghe.example.com', mine), WriteShapeError);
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe('#78 the per-PR lock is never taken from a live run', () => {
  useStateDir();
  const lockPath = () => `${ledgerPath(dir, 'github', REPO, 12)}.lock`;
  const makeStale = async (file) => {
    const longAgo = new Date(Date.now() - 60 * 60 * 1000);
    await utimes(file, longAgo, longAgo);
    return (await stat(file)).mtimeMs;
  };

  beforeEach(async () => { await mkdir(path.dirname(lockPath()), { recursive: true }); });

  it('removes the lock it saw go stale and takes it, leaving no guard file behind', async () => {
    await writeFile(lockPath(), 'crashed');
    const seen = await makeStale(lockPath());
    assert.equal(await reclaimStaleLock(lockPath(), seen, 'mine'), true);
    assert.equal(await readFile(lockPath(), 'utf8'), 'mine');
    await assert.rejects(readFile(`${lockPath()}.reclaim`), { code: 'ENOENT' });
  });

  it('leaves a lock alone when another run replaced it after the stale check', async () => {
    await writeFile(lockPath(), 'crashed');
    const seen = await makeStale(lockPath());
    // Another run reclaimed it and now holds a live lock: same path, new file, new modification time.
    await rm(lockPath());
    await writeFile(lockPath(), 'live');
    assert.equal(await reclaimStaleLock(lockPath(), seen, 'mine'), false);
    assert.equal(await readFile(lockPath(), 'utf8'), 'live', 'the live lock is untouched');
  });

  it('leaves a lock alone while it is fresh, even when its modification time is the one that was seen', async () => {
    await writeFile(lockPath(), 'live');
    const seen = (await stat(lockPath())).mtimeMs;
    assert.equal(await reclaimStaleLock(lockPath(), seen, 'mine'), false);
    assert.equal(await readFile(lockPath(), 'utf8'), 'live');
  });

  it('waits when another run is reclaiming, and clears a guard left by a crashed run', async () => {
    await writeFile(lockPath(), 'crashed');
    const seen = await makeStale(lockPath());
    await writeFile(`${lockPath()}.reclaim`, 'other');
    assert.equal(await reclaimStaleLock(lockPath(), seen, 'mine'), false, 'a fresh guard means someone is reclaiming');
    assert.equal(await readFile(lockPath(), 'utf8'), 'crashed', 'the lock was not touched meanwhile');
    await makeStale(`${lockPath()}.reclaim`);
    assert.equal(await reclaimStaleLock(lockPath(), seen, 'mine'), false, 'the stale guard is removed, the lock is taken next time');
    assert.equal(await reclaimStaleLock(lockPath(), seen, 'mine'), true);
  });

  it('keeps runs apart: with a stale lock lying around, no two runs are inside the lock at once', async () => {
    await writeFile(lockPath(), 'crashed');
    await makeStale(lockPath());
    let inside = 0;
    let mostAtOnce = 0;
    let finished = 0;
    const run = async () => {
      const ledger = await Ledger.load({ dir, provider: 'github', repo: REPO, number: 12 });
      await ledger.withLock(async () => {
        inside += 1;
        mostAtOnce = Math.max(mostAtOnce, inside);
        await sleep(15);
        inside -= 1;
        finished += 1;
      });
    };
    await Promise.all(Array.from({ length: 6 }, run));
    assert.equal(mostAtOnce, 1);
    assert.equal(finished, 6);
    await assert.rejects(readFile(lockPath()), { code: 'ENOENT' });
  });

  it('removes only a lock that still carries its own token', async () => {
    const ledger = await Ledger.load({ dir, provider: 'github', repo: REPO, number: 12 });
    const lock = await ledger.acquireLock(Date.now() + 1000);
    await writeFile(lock.lockFile, 'another-run'); // the lock was taken over while this run was slow
    await ledger.releaseLock(lock);
    assert.equal(await readFile(lockPath(), 'utf8'), 'another-run', 'a lock owned by another run is not removed');
    await writeFile(lock.lockFile, lock.token);
    await ledger.releaseLock(lock);
    await assert.rejects(readFile(lockPath()), { code: 'ENOENT' });
  });

  /** One run holds the lock for `holdMs`; a second run starts waiting `delayMs` later. Returns the most inside at once. */
  async function overlap({ holdMs, delayMs, options }) {
    let inside = 0;
    let mostAtOnce = 0;
    const hold = (ms) => withFileLock(lockPath(), async () => {
      inside += 1;
      mostAtOnce = Math.max(mostAtOnce, inside);
      await sleep(ms);
      inside -= 1;
    }, 5000, options);
    await Promise.all([hold(holdMs), sleep(delayMs).then(() => hold(10))]);
    return mostAtOnce;
  }

  it('renews the lock while a long run holds it, so another run never takes it over', async () => {
    // The run holds the lock for four times the stale limit; the heartbeat keeps the lock fresh the whole time.
    assert.equal(await overlap({ holdMs: 600, delayMs: 100, options: { staleMs: 150, heartbeatMs: 30 } }), 1);
  });

  it('would lose the lock without renewal: the control for the test above', async () => {
    // Same run, heartbeat effectively off: the second run finds the lock stale and takes it while the first is inside.
    assert.equal(await overlap({ holdMs: 600, delayMs: 100, options: { staleMs: 150, heartbeatMs: 1e9 } }), 2);
  });

  it('reports a lock that was taken over while the run held it', async () => {
    await assert.rejects(
      withFileLock(lockPath(), async () => {
        await writeFile(lockPath(), 'another-run'); // another run took over the lock
        await sleep(150);
      }, 1000, { staleMs: 60 * 1000, heartbeatMs: 20 }),
      LockLostError,
    );
    assert.equal(await readFile(lockPath(), 'utf8'), 'another-run', 'the other run lock is left alone');
  });

  it('does not touch a lock that carries another run token when renewing', async () => {
    const lock = { lockFile: lockPath(), token: 'mine' };
    await writeFile(lockPath(), 'another-run');
    assert.equal(await renewFileLock(lock), false);
    await writeFile(lockPath(), 'mine');
    const old = new Date(Date.now() - 60 * 60 * 1000);
    await utimes(lockPath(), old, old);
    assert.equal(await renewFileLock(lock), true);
    assert.ok(Date.now() - (await stat(lockPath())).mtimeMs < 5000, 'the lock was touched');
  });
});

describe('#78 a push goes only to the PR branch', () => {
  const record = { headRef: 'feature/retry-backoff', mine: true };
  const push = (...argv) => assertPushTarget({ command: 'git', args: argv }, record);

  it('starts a colon refspec from HEAD only: any other source would push history that is not the PR checkout', () => {
    assert.doesNotThrow(() => push('push', 'origin', 'HEAD:feature/retry-backoff'));
    assert.doesNotThrow(() => push('push', 'origin', 'HEAD:refs/heads/feature/retry-backoff'));
    for (const source of ['local-unreviewed-branch', 'main', 'abc1234', 'refs/tags/v1', 'feature/other', 'HEAD~1', '']) {
      assert.throws(() => push('push', 'origin', `${source}:feature/retry-backoff`), /starts from HEAD/, source || 'empty source');
    }
  });

  it('pushes a fork branch only when the author allowed maintainer edits, and a same-repository branch always', () => {
    const pushWith = (extra) => assertPushTarget({ command: 'git', args: ['push', 'origin', 'feature/retry-backoff'] }, { ...record, ...extra });
    assert.doesNotThrow(() => pushWith({ isCrossRepository: false, maintainerCanModify: false }));
    assert.doesNotThrow(() => pushWith({ isCrossRepository: true, maintainerCanModify: true }));
    assert.throws(() => pushWith({ isCrossRepository: true, maintainerCanModify: false }), /did not allow maintainer edits/);
    assert.throws(() => pushWith({ isCrossRepository: true }), /did not allow maintainer edits/);
  });

  it('needs a verifier pass or fix for the current head to push to someone else\'s PR, and none for the user\'s own', () => {
    const base = { ...record, repo: REPO, number: 12, head: SHA };
    const pushWith = (extra) => assertPushTarget({ command: 'git', args: ['push', 'origin', 'feature/retry-backoff'] }, { ...base, ...extra });
    assert.doesNotThrow(() => pushWith({ mine: true }));
    assert.doesNotThrow(() => pushWith({ mine: false, verifierVerdict: 'pass', verifierHead: SHA, verifierPr: `${REPO}#12` }));
    assert.doesNotThrow(() => pushWith({ mine: false, verifierVerdict: 'fix', verifierHead: SHA, verifierPr: `${REPO}#12` }));
    for (const extra of [
      {}, { verifierVerdict: 'pass', verifierHead: SHA }, { verifierVerdict: 'block', verifierHead: SHA }, { verifierVerdict: 'hold', verifierHead: SHA },
      { verifierVerdict: 'pass' }, { verifierVerdict: 'pass', verifierHead: NEW_SHA }, { verifierVerdict: 'pass', verifierHead: SHA, verifierPr: `${REPO}#13` },
    ]) {
      assert.throws(() => pushWith({ mine: false, ...extra }), WriteShapeError, JSON.stringify(extra));
    }
    // A record that does not say whose PR it is counts as someone else's, so it needs the verdict too.
    assert.throws(() => pushWith({ mine: undefined }), WriteShapeError);
    assert.throws(() => pushWith({ mine: 'yes' }), WriteShapeError);
  });

  it('expects origin in the worktree to be the fork for a fork PR, and the PR\'s own repository otherwise', () => {
    const fork = { provider: 'github', repo: REPO, headRepo: 'contributor/example-app' };
    assert.doesNotThrow(() => assertPushRemote('git@github.com:contributor/example-app.git', fork));
    assert.throws(() => assertPushRemote(`git@github.com:${REPO}.git`, fork), /not github.com\/contributor\/example-app/);
    const same = { provider: 'github', repo: REPO, headRepo: REPO };
    assert.doesNotThrow(() => assertPushRemote(`git@github.com:${REPO}.git`, same));
    assert.throws(() => assertPushRemote('git@github.com:contributor/example-app.git', same), WriteShapeError);
  });

  it('accepts the PR branch, spelled the ways git allows', () => {
    assert.doesNotThrow(() => push('push', 'origin', 'feature/retry-backoff'));
    assert.doesNotThrow(() => push('push', '-u', 'origin', 'feature/retry-backoff'));
    assert.doesNotThrow(() => push('push', 'origin', 'HEAD:feature/retry-backoff'));
    assert.doesNotThrow(() => push('-C', '/work/tree', 'push', 'origin', 'HEAD:refs/heads/feature/retry-backoff'));
  });

  it('rejects a push to any other branch, including a protected one', () => {
    for (const argv of [
      ['push', 'origin', 'main'], ['push', 'origin', 'HEAD:main'], ['push', 'origin', 'develop'],
      ['push', 'origin', 'feature/other'], ['push', 'origin', 'HEAD'], ['-C', '/w', 'push', 'origin', 'main'],
    ]) {
      assert.throws(() => push(...argv), WriteShapeError, argv.join(' '));
    }
  });

  it('rejects a push to a remote other than origin, with no branch, or with several', () => {
    for (const argv of [
      ['push', 'upstream', 'feature/retry-backoff'], ['push', 'origin'], ['push'], ['push', 'origin', 'a', 'b'],
    ]) {
      assert.throws(() => push(...argv), WriteShapeError, argv.join(' '));
    }
  });

  it('rejects any push when the PR branch is itself a protected branch, and when there is no record', () => {
    assert.throws(() => assertPushTarget({ command: 'git', args: ['push', 'origin', 'main'] }, { headRef: 'main' }), /protected branch/);
    assert.throws(() => assertPushTarget({ command: 'git', args: ['push', 'origin', 'x'] }, { headRef: 'release/1.0' }), /protected branch/);
    assert.throws(() => assertPushTarget({ command: 'git', args: ['push', 'origin', 'x'] }, {}), /needs the PR record/);
  });

  it('allows only the push options that cannot push more than the one branch', () => {
    for (const option of ['-u', '--set-upstream', '-q', '--quiet', '-v', '--verbose', '-n', '--dry-run']) {
      assert.doesNotThrow(() => push('push', option, 'origin', 'feature/retry-backoff'), option);
    }
    for (const option of ['--follow-tags', '--tags', '--all', '--branches', '--mirror', '--no-verify', '--force', '--repo=other',
      '--receive-pack=x', '-o', '--push-option=x', '--atomic', '--signed']) {
      assert.throws(() => push('push', option, 'origin', 'feature/retry-backoff'), WriteShapeError, option);
    }
  });

  it('reads the host and repository out of every kind of remote URL', () => {
    for (const url of [
      'git@github.com:Example-Org/Example-App.git', 'https://github.com/example-org/example-app', 'https://github.com/example-org/example-app.git/',
      'ssh://git@github.com/example-org/example-app.git', 'https://user:token@github.com/example-org/example-app.git',
    ]) {
      assert.deepEqual(parseRemoteUrl(url), { host: 'github.com', repo: 'example-org/example-app' }, url);
    }
    assert.deepEqual(parseRemoteUrl('git@git.example.com:group/sub/project.git'), { host: 'git.example.com', repo: 'group/sub/project' });
    assert.equal(parseRemoteUrl('not a url'), null);
    assert.equal(parseRemoteUrl(''), null);
  });

  it('requires origin in the worktree to be the PR repository, on the right host', () => {
    const github = { provider: 'github', repo: REPO };
    assert.doesNotThrow(() => assertPushRemote(`git@github.com:${REPO}.git`, github));
    assert.doesNotThrow(() => assertPushRemote(`https://github.com/${REPO.toUpperCase()}`, github), 'case does not matter');
    for (const url of [
      'git@github.com:example-org/other-app.git', 'git@github.com:other-org/example-app.git', `git@git.example.com:${REPO}.git`,
      `https://evil.example.com/github.com/${REPO}`, 'nonsense',
    ]) {
      assert.throws(() => assertPushRemote(url, github), /origin in the worktree is/, url);
    }
    const gitlab = { provider: 'gitlab', repo: REPO };
    assert.doesNotThrow(() => assertPushRemote(`git@git.example.com:${REPO}.git`, gitlab, 'git.example.com'));
    assert.throws(() => assertPushRemote(`git@github.com:${REPO}.git`, gitlab, 'git.example.com'), /origin in the worktree is/);
    assert.throws(() => assertPushRemote(`git@git.example.com:${REPO}.git`, gitlab), /origin in the worktree is/, 'no GitLab host configured');
  });

  it('knows which directory a push runs in', () => {
    assert.equal(pushDirectory({ command: 'git', args: ['-C', '/work/tree', 'push', 'origin', 'x'] }), '/work/tree');
    assert.equal(pushDirectory({ command: 'git', args: ['push', 'origin', 'x'] }), null);
  });

  it('leaves commands that are not a push to the class check', () => {
    assert.doesNotThrow(() => assertPushTarget({ command: 'git', args: ['status'] }, {}));
  });

  it('is enforced by the gate, in a dry run too, so a mistaken push is caught before anyone enables the class', async () => {
    const runner = mockRunner();
    const gate = createWriteGate({ enabled: [], runner });
    const rec = mergeRecord();
    await assert.rejects(gate.perform('push', { command: 'git', args: ['push', 'origin', 'main'] }, rec), WriteShapeError);
    const outcome = await gate.perform('push', { command: 'git', args: ['push', 'origin', rec.headRef] }, rec);
    assert.equal(outcome.dryRun, true);
    const live = createWriteGate({ enabled: ['push'], runner });
    await assert.rejects(live.perform('push', { command: 'git', args: ['push', 'origin', 'main'] }, rec), WriteShapeError);
    assert.equal(runner.calls.length, 0);
  });
});

describe('#78 a command runs only for the provider the locator names', () => {
  const target = (command, args, provider) => assertTargetMatches({ command, args }, { provider, repo: REPO, number: 12 });

  it('binds gh to github and glab to gitlab', () => {
    assert.doesNotThrow(() => target('gh', ['pr', 'comment', '12', '--repo', REPO], 'github'));
    assert.doesNotThrow(() => target('glab', ['mr', 'note', '12', '-R', REPO, '-m', 'x'], 'gitlab'));
    assert.throws(() => target('gh', ['pr', 'comment', '12', '--repo', REPO], 'gitlab'), /gitlab pull request is acted on with glab, not gh/);
    assert.throws(() => target('glab', ['mr', 'note', '12', '-R', REPO, '-m', 'x'], 'github'), WriteShapeError);
  });

  it('accepts a host prefix only for the locator\'s own provider', () => {
    const host = 'git.example.com';
    const targetRepo = (command, repoArg, provider, flag = '--repo') => assertTargetMatches(
      { command, args: ['pr', 'comment', '12', flag, repoArg] }, { provider, repo: REPO, number: 12 }, { gitlabHost: host });
    // GitHub: github.com is its host; the GitLab host is not.
    assert.doesNotThrow(() => targetRepo('gh', `github.com/${REPO}`, 'github'));
    assert.throws(() => targetRepo('gh', `${host}/${REPO}`, 'github'), WriteShapeError);
    // GitLab: only the configured host; github.com is part of the path, so it is another repository.
    const gitlab = (repoArg) => assertTargetMatches({ command: 'glab', args: ['mr', 'note', '12', '-R', repoArg] },
      { provider: 'gitlab', repo: REPO, number: 12 }, { gitlabHost: host });
    assert.doesNotThrow(() => gitlab(`${host}/${REPO}`));
    assert.doesNotThrow(() => gitlab(REPO));
    assert.throws(() => gitlab(`github.com/${REPO}`), WriteShapeError, 'a github.com path for a GitLab locator');
    assert.throws(() => gitlab(`https://github.com/${REPO}.git`), WriteShapeError);
  });

  it('keeps the old behaviour when a locator names no provider', () => {
    assert.doesNotThrow(() => assertTargetMatches({ command: 'gh', args: ['pr', 'comment', '12', '--repo', REPO] }, { repo: REPO, number: 12 }));
  });
});

describe('#78 resolving a review thread is the only GraphQL call', () => {
  const graphql = (...extra) => assertCommandMatchesClass('review', { command: 'gh', args: ['api', 'graphql', ...extra] });

  it('allows the resolve-thread mutation with a thread id', () => {
    assert.doesNotThrow(() => graphql('-f', `query=${RESOLVE_THREAD_QUERY}`, '-f', 'id=PRRT_kwDOabc123'));
  });

  it('rejects any other query or mutation, a missing id, and a second query', () => {
    assert.throws(() => graphql('-f', 'query=mutation { deleteIssue(input: {issueId: "x"}) { clientMutationId } }', '-f', 'id=PRRT_x'), WriteShapeError);
    assert.throws(() => graphql('-f', `query=${RESOLVE_THREAD_QUERY}`), WriteShapeError, 'no thread id');
    assert.throws(() => graphql('-f', `query=${RESOLVE_THREAD_QUERY}`, '-f', 'query=query { viewer { login } }', '-f', 'id=PRRT_x'), WriteShapeError);
    assert.throws(() => graphql('-f', 'id=PRRT_x'), WriteShapeError, 'no query');
  });

  it('accepts the two fields in either order', () => {
    assert.doesNotThrow(() => graphql('-f', 'id=PRRT_x', '-f', `query=${RESOLVE_THREAD_QUERY}`));
  });

  it('rejects every extra argument: a method, an input file, another host, another field, or a different flag', () => {
    const base = ['-f', `query=${RESOLVE_THREAD_QUERY}`, '-f', 'id=PRRT_x'];
    for (const extra of [
      ['-X', 'DELETE'], ['--method', 'DELETE'], ['--method', 'POST'], ['--input', '/tmp/x.json'], ['--hostname', 'git.example.com'],
      ['-f', 'extra=1'], ['-F', 'extra=1'], ['--paginate'], ['--jq', '.'],
    ]) {
      assert.throws(() => graphql(...base, ...extra), WriteShapeError, extra.join(' '));
      assert.throws(() => graphql(...extra, ...base), WriteShapeError, `${extra.join(' ')} first`);
    }
    assert.throws(() => graphql('-F', `query=${RESOLVE_THREAD_QUERY}`, '-f', 'id=PRRT_x'), WriteShapeError, '-F in place of -f');
    assert.throws(() => graphql('-f', `query=${RESOLVE_THREAD_QUERY}`, '-f', 'id='), WriteShapeError, 'an empty id');
  });

  it('is not a way to merge, approve, or push: it runs only as the review class', () => {
    const args = ['api', 'graphql', '-f', `query=${RESOLVE_THREAD_QUERY}`, '-f', 'id=PRRT_x'];
    for (const writeClass of ['comment', 'approval', 'merge', 'push', 'update-branch']) {
      assert.throws(() => assertCommandMatchesClass(writeClass, { command: 'gh', args }), WriteShapeError, writeClass);
    }
  });
});

describe('#78 the verifier verdict record', () => {
  const finding = (id, severity) => ({ id, severity, evidence: 'seen at a link', fixable: false });
  const verdict = (extra = {}) => ({
    pr: 'example-org/example-app#12', standardsVersion: '0.2.0', verdict: 'pass', headSha: SHA, findings: [], ...extra,
  });

  it('accepts a record with the head commit, warnings, and passed checks, and returns what the gate needs', () => {
    const result = validateVerdict(verdict({ warnings: [{ id: 'T4', evidence: 'no AI box' }], passed: ['I1', 'S1'] }));
    assert.deepEqual(result, { verdict: 'pass', headSha: SHA, pr: 'example-org/example-app#12' });
  });

  it('requires the PR the verdict covers, because two PRs can share a head commit', () => {
    for (const pr of [undefined, '', 'example-org/example-app', '12', 'has space#12']) {
      assert.throws(() => validateVerdict(verdict({ pr })), /name the PR it covers/, String(pr));
    }
  });

  it('requires the head commit the verdict covers', () => {
    assert.throws(() => validateVerdict(verdict({ headSha: undefined })), /headSha/);
    assert.throws(() => validateVerdict(verdict({ headSha: '' })), /headSha/);
  });

  it('requires one standard ID per finding, so a combined finding is listed as separate findings', () => {
    for (const id of ['I2/I3', 'E1 to E6', 'E1,E2', 'e1', '', undefined]) {
      assert.throws(() => validateVerdict(verdict({ verdict: 'block', findings: [finding(id, 'BLOCK')] })), /exactly one standard ID/, String(id));
    }
    assert.throws(() => validateVerdict(verdict({ warnings: [{ id: 'D1/D5', evidence: 'x' }] })), /exactly one standard ID/);
  });

  it('keeps the verdict consistent with its findings', () => {
    assert.throws(() => validateVerdict(verdict({ findings: [finding('E1', 'BLOCK')] })), /pass verdict cannot carry/);
    assert.throws(() => validateVerdict(verdict({ findings: [finding('T3', 'FIX')] })), /pass verdict cannot carry/);
    assert.throws(() => validateVerdict(verdict({ verdict: 'block', findings: [finding('T3', 'FIX')] })), /at least one BLOCK/);
    assert.throws(() => validateVerdict(verdict({ verdict: 'fix', findings: [finding('E1', 'BLOCK'), finding('T3', 'FIX')] })), /fix verdict/);
    assert.throws(() => validateVerdict(verdict({ verdict: 'maybe' })), /one of pass, fix, block, hold/);
    assert.throws(() => validateVerdict(verdict({ findings: [finding('E1', 'SEVERE')] })), /unknown severity/);
  });

  it('accepts a hold only with what the PR is waiting for', () => {
    assert.throws(() => validateVerdict(verdict({ verdict: 'hold' })), /waitingFor/);
    assert.throws(() => validateVerdict(verdict({ verdict: 'hold', waitingFor: '  ' })), /waitingFor/);
    assert.deepEqual(validateVerdict(verdict({ verdict: 'hold', waitingFor: 'a release of the parser library with the fix' })),
      { verdict: 'hold', headSha: SHA, pr: 'example-org/example-app#12' });
  });

  it('binds a verdict file to its PR: a pass for another PR does not merge this one, even on the same head commit', () => {
    const record = { ...mergeRecord(), verifierPr: 'example-org/example-app#12' };
    assert.doesNotThrow(() => guardMerge(mergeCommand, record));
    assert.doesNotThrow(() => guardMerge(mergeCommand, { ...record, verifierPr: 'EXAMPLE-ORG/Example-App#12' }), 'case does not matter');
    for (const verifierPr of ['example-org/example-app#13', 'example-org/other-app#12']) {
      assert.throws(() => guardMerge(mergeCommand, { ...record, verifierPr }), /verdict is for .* not example-org\/example-app#12/, verifierPr);
    }
  });

  it('never lets a hold, block, or fix verdict reach a merge', () => {
    for (const v of ['hold', 'block', 'fix']) {
      assert.throws(() => guardMerge(mergeCommand, { ...mergeRecord(), verifierVerdict: v }), MergeGuardError, v);
    }
  });

  it('records the new comment kinds the swarm posts for a held PR and for an approval it is unsure of', async () => {
    const ledger = await Ledger.load({ dir: await mkdtemp(path.join(tmpdir(), 'pr-swarm-kinds-')), provider: 'github', repo: REPO, number: 12 });
    for (const kind of ['icebox-notice', 'hold-notice', 'approval-pending']) {
      assert.equal(ledger.shouldPost(kind, SHA), true);
      ledger.recordComment({ kind, sha: SHA, url: null, postedAt: new Date(NOW).toISOString() });
      assert.equal(ledger.shouldPost(kind, SHA), false, `${kind} is posted once per commit`);
    }
    assert.throws(() => ledger.recordComment({ kind: 'made-up', sha: SHA }), LedgerError);
  });
});
