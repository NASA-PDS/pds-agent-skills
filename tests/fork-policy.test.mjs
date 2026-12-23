import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { classify } from '../static/marketplace/skills/triaging-open-prs/scripts/triage-prs.mjs';
import { EXIT, run } from '../static/marketplace/skills/triaging-open-prs/scripts/ledger-cli.mjs';
import {
  COMMENT_KINDS, COPILOT_REVIEWER_FIELD, WriteShapeError, assertCommandMatchesClass, assertCopilotRequestAllowed, assertPushTarget,
  commandTarget, isCopilotRequestInvocation,
} from '../static/marketplace/skills/triaging-open-prs/scripts/ledger.mjs';
import {
  AGENTS_DIR, NOW, OPTIONS, OWN, PRODUCTS_FIXTURE, SKILL_DIR, githubRecordPatched,
} from './helpers.mjs';

// A contributor's fork is left strictly alone: the swarm never pushes to it. It comments and reviews, and asks Copilot to
// review a fork PR once per head when Copilot has neither reviewed that head nor been requested.

const REPO = 'example-org/example-app';
const SHA = '1111111111111111111111111111111111111111';
const PR = ['--provider', 'github', '--repo', REPO, '--number', '12'];
const FORK = { isCrossRepository: true, headRepositoryOwner: { login: 'contributor' }, headRepository: { name: 'example-app' } };
const REQUEST = ['gh', 'api', '--method', 'POST', `repos/${REPO}/pulls/12/requested_reviewers`, '-f', COPILOT_REVIEWER_FIELD];

let dir;
/** Give every test in the enclosing describe its own empty state directory. */
function useDir() {
  beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), 'pr-swarm-fork-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
}

/** A fork PR still waiting for its first review, as the triage records it. */
const forkRecord = (patch = {}) => classify(githubRecordPatched('outsideContributor', { ...FORK, ...patch }), OPTIONS);

async function recordFile(record) {
  const file = path.join(dir, 'record.json');
  await writeFile(file, JSON.stringify(record));
  return file;
}

function perform(args, { writes, runner = async () => 'ok' } = {}) {
  return run(['perform', ...args], {
    env: {
      PR_SWARM_STATE_DIR: dir, PR_SWARM_PRODUCTS_FILE: PRODUCTS_FIXTURE, PR_SWARM_OWNERS: 'example-org', ...(writes ? { PR_SWARM_WRITES: writes } : {}),
    },
    runner, now: () => NOW,
  });
}

describe('a fork PR is never pushed to', () => {
  useDir();

  const push = { command: 'git', args: ['push', 'origin', 'feature/retry-backoff'] };

  it('refuses the push for the user\'s own and for another author\'s fork PR, with or without maintainer edits', () => {
    for (const patch of [{ mine: true }, { mine: false, verifierVerdict: 'pass' }]) {
      for (const fork of [{ isCrossRepository: true }, { isCrossRepository: true, maintainerCanModify: true }]) {
        assert.throws(() => assertPushTarget(push, { headRef: 'feature/retry-backoff', ...patch, ...fork }), /never pushes to/);
      }
    }
  });

  it('refuses it through perform --class push, even with push enabled, and runs nothing', async () => {
    const calls = [];
    const file = await recordFile({ ...classify(githubRecordPatched('approvedClean', FORK), OWN), verifierVerdict: 'pass' });
    const args = ['--class', 'push', '--record-file', file, ...PR, '--', 'git', 'push', 'origin', 'feature/retry-backoff'];
    await assert.rejects(perform(args, { writes: 'push', runner: async (inv) => { calls.push(inv); return ''; } }), WriteShapeError);
    assert.equal(calls.length, 0);
  });

  it('still pushes a same-repository branch of the user\'s own PR', () => {
    assert.doesNotThrow(() => assertPushTarget(push, { headRef: 'feature/retry-backoff', mine: true, isCrossRepository: false, repo: REPO, headRepo: REPO }));
  });

  it('pr-update says it never pushes to a fork and reports it left to the author', async () => {
    const text = await readFile(path.join(AGENTS_DIR, 'pr-update', 'AGENT.md'), 'utf8');
    assert.match(text, /Never commit or push to a contributor's fork/);
    assert.match(text, /left to the author \(fork\)/);
    assert.doesNotMatch(text, /maintainerCanModify/);
    const skill = await readFile(path.join(SKILL_DIR, 'SKILL.md'), 'utf8');
    assert.match(skill, /## Contributor forks/);
    assert.doesNotMatch(skill, /allowed maintainer edits/);
  });
});

describe('the triage record says whether Copilot reviewed the head or was requested', () => {
  const copilot = { login: 'copilot-pull-request-reviewer' };

  it('asks for Copilot on a fork PR in the review route that Copilot has not seen', () => {
    const rec = forkRecord();
    assert.equal(rec.route, 'review');
    assert.equal(rec.copilotReviewedHead, false);
    assert.equal(rec.copilotRequested, false);
    assert.equal(rec.copilotRequestNeeded, true);
  });

  it('does not ask when Copilot reviewed the current head or is already requested', () => {
    // The head commit is dated 2026-11-30 in the fixture, so a review after that covers it and one before does not.
    const after = forkRecord({ latestReviews: [{ author: copilot, state: 'COMMENTED', submittedAt: '2026-12-01T00:00:00Z' }] });
    assert.equal(after.copilotReviewedHead, true);
    assert.equal(after.copilotRequestNeeded, false);
    const before = forkRecord({ latestReviews: [{ author: copilot, state: 'COMMENTED', submittedAt: '2026-11-29T00:00:00Z' }] });
    assert.equal(before.copilotReviewedHead, false);
    assert.equal(before.copilotRequestNeeded, true);
    const requested = forkRecord({ reviewRequests: [{ __typename: 'Bot', login: 'copilot-pull-request-reviewer' }] });
    assert.equal(requested.copilotRequested, true);
    assert.equal(requested.copilotRequestNeeded, false);
  });

  it('never asks for a PR from the PR\'s own repository', () => {
    const rec = classify(githubRecordPatched('outsideContributor', {}), OPTIONS);
    assert.equal(rec.copilotRequestNeeded, false);
  });
});

describe('the Copilot request is one exact command', () => {
  it('is accepted for the review class, and recognized', () => {
    const invocation = { command: REQUEST[0], args: REQUEST.slice(1) };
    assert.equal(isCopilotRequestInvocation(invocation), true);
    assert.doesNotThrow(() => assertCommandMatchesClass('review', invocation));
    assert.ok(COMMENT_KINDS.includes('copilot-request'));
  });

  it('is refused for any other reviewer, field, endpoint, method, option, or class', () => {
    const bad = [
      REQUEST.map((a) => (a === COPILOT_REVIEWER_FIELD ? 'reviewers[]=some-person' : a)),
      REQUEST.map((a) => (a === COPILOT_REVIEWER_FIELD ? 'reviewers[]=copilot-pull-request-reviewer' : a)),
      [...REQUEST, '-f', 'reviewers[]=some-person'],
      [...REQUEST, '-f', 'team_reviewers[]=example-committers'],
      [...REQUEST, '--hostname', 'other.example'],
      [...REQUEST, '--input', '/tmp/x.json'],
      REQUEST.map((a) => (a === 'POST' ? 'DELETE' : a)),
      REQUEST.filter((a) => a !== '--method' && a !== 'POST'),
      REQUEST.map((a) => (a.endsWith('/requested_reviewers') ? `repos/${REPO}/pulls/12/requested_reviewers/extra` : a)),
      REQUEST.map((a) => (a.endsWith('/requested_reviewers') ? `repos/${REPO}/issues/12/assignees` : a)),
    ];
    for (const argv of bad) {
      assert.throws(() => assertCommandMatchesClass('review', { command: argv[0], args: argv.slice(1) }), WriteShapeError, argv.join(' '));
    }
    for (const writeClass of ['comment', 'approval', 'merge', 'push', 'update-branch']) {
      assert.throws(() => assertCommandMatchesClass(writeClass, { command: REQUEST[0], args: REQUEST.slice(1) }), WriteShapeError, writeClass);
    }
  });

  it('is allowed only for a GitHub fork PR that Copilot has neither reviewed nor been asked to review', () => {
    assert.doesNotThrow(() => assertCopilotRequestAllowed(forkRecord()));
    assert.throws(() => assertCopilotRequestAllowed({ ...forkRecord(), copilotReviewedHead: true }), WriteShapeError);
    assert.throws(() => assertCopilotRequestAllowed({ ...forkRecord(), copilotRequested: true }), WriteShapeError);
    assert.throws(() => assertCopilotRequestAllowed(classify(githubRecordPatched('outsideContributor', {}), OPTIONS)), WriteShapeError);
  });
});

describe('the Copilot request goes through perform once per head', () => {
  useDir();

  const args = (file, sha = SHA) => ['--class', 'review', '--kind', 'copilot-request', '--sha', sha, '--record-file', file, ...PR, '--', ...REQUEST];

  it('is a dry run unless review is enabled, and then posts once for a head and again for a new head', async () => {
    const calls = [];
    const runner = async (inv) => { calls.push(inv); return 'requested'; };
    const file = await recordFile(forkRecord());
    assert.equal((await perform(args(file), { runner })).code, EXIT.DRY_RUN);
    assert.equal(calls.length, 0);
    assert.equal((await perform(args(file), { writes: 'review', runner })).code, EXIT.OK);
    assert.equal((await perform(args(file), { writes: 'review', runner })).code, EXIT.NO, 'the same head is not asked twice');
    assert.equal(calls.length, 1);
    assert.equal((await perform(args(file, '2222222222222222222222222222222222222222'), { writes: 'review', runner })).code, EXIT.OK);
    assert.equal(calls.length, 2);
  });

  it('is refused when Copilot already reviewed or was requested, and for the wrong kind', async () => {
    const calls = [];
    const runner = async (inv) => { calls.push(inv); return ''; };
    const reviewed = await recordFile({ ...forkRecord(), copilotReviewedHead: true });
    await assert.rejects(perform(args(reviewed), { writes: 'review', runner }), WriteShapeError);
    const file = await recordFile(forkRecord());
    const wrongKind = ['--class', 'review', '--kind', 'review', '--sha', SHA, '--record-file', file, ...PR, '--', ...REQUEST];
    await assert.rejects(perform(wrongKind, { writes: 'review', runner }), WriteShapeError);
    const otherReviewer = args(file).map((a) => (a === COPILOT_REVIEWER_FIELD ? 'reviewers[]=some-person' : a));
    await assert.rejects(perform(otherReviewer, { writes: 'review', runner }), WriteShapeError);
    assert.equal(calls.length, 0);
  });

  it('is refused for a PR that is not a fork', async () => {
    const file = await recordFile(classify(githubRecordPatched('outsideContributor', {}), OPTIONS));
    await assert.rejects(perform(args(file), { writes: 'review' }), WriteShapeError);
  });

  it('pr-triage documents the one command, with its kind and head', async () => {
    const text = await readFile(path.join(AGENTS_DIR, 'pr-triage', 'AGENT.md'), 'utf8');
    assert.match(text, /perform --class review --kind copilot-request --sha "\$HEAD_SHA"/);
    assert.match(text, /reviewers\[\]=copilot-pull-request-reviewer\[bot\]/);
  });
});

describe('a command names its repository once', () => {
  it('rejects a second --repo or -R, in any mix of forms', () => {
    for (const extra of [['--repo', 'attacker/other'], ['-R', 'attacker/other'], ['--repo=attacker/other']]) {
      const invocation = { command: 'gh', args: ['pr', 'comment', '12', '--repo', REPO, '--body-file', '/tmp/b.md', ...extra] };
      assert.throws(() => commandTarget([invocation.command, ...invocation.args]), /more than once/, extra.join(' '));
    }
    assert.deepEqual(commandTarget(['gh', 'pr', 'comment', '12', '--repo', REPO]), { repo: REPO, number: 12 });
  });
});

describe('a bare push names the local branch, not the checkout', () => {
  it('still accepts git push origin <PR branch>, which pushes that local branch only', () => {
    assert.doesNotThrow(() => assertPushTarget({ command: 'git', args: ['push', 'origin', 'feature/retry-backoff'] },
      { headRef: 'feature/retry-backoff', mine: true, repo: REPO, headRepo: REPO }));
  });
});
