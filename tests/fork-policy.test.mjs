import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { classify, fetchCopilotState } from '../static/marketplace/skills/triaging-open-prs/scripts/triage-prs.mjs';
import { EXIT, run } from '../static/marketplace/skills/triaging-open-prs/scripts/ledger-cli.mjs';
import {
  COMMENT_KINDS, COPILOT_REVIEWER_FIELD, WriteShapeError, assertCommandMatchesClass, assertCopilotRequestAllowed, assertPushTarget,
  commandTarget, isCopilotRequestInvocation,
} from '../static/marketplace/skills/triaging-open-prs/scripts/ledger.mjs';
import {
  AGENTS_DIR, NOW, OPTIONS, OWN, PRODUCTS_FIXTURE, SKILL_DIR, githubRecordPatched,
} from './helpers.mjs';

// A contributor's fork is left strictly alone: the swarm never pushes to it. For every PR it reviews, the swarm asks
// Copilot to review once per head when Copilot has neither reviewed that head (by the review's commit id) nor been requested.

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

describe('the triage record says whether Copilot reviewed the current head or was requested', () => {
  const HEAD = githubRecordPatched('outsideContributor', {}).head;
  const OLD = 'ffffffffffffffffffffffffffffffffffffffff';
  const review = (commitOid, extra = {}) => ({ login: 'copilot-pull-request-reviewer', commitOid, submittedAt: '2026-12-01T00:00:00Z', ...extra });

  it('asks for Copilot on any PR in the review route that Copilot has not reviewed at its head', () => {
    for (const rec of [classify(githubRecordPatched('outsideContributor', {}), OPTIONS), forkRecord()]) {
      assert.equal(rec.route, 'review');
      assert.equal(rec.copilotReviewedHead, false);
      assert.equal(rec.copilotRequested, false);
      assert.equal(rec.copilotRequestNeeded, true);
    }
  });

  it('asks in the request-changes route too, so a PR with open threads still gets Copilot\'s review', () => {
    const rec = classify(githubRecordPatched('outsideContributor', {}, REPO, { copilot: { reviews: [review(OLD)] } }), OPTIONS);
    const withThreads = classify(
      { ...githubRecordPatched('outsideContributor', {}), unresolvedDiscussions: true, unresolvedThreadCount: 1 }, OPTIONS);
    assert.equal(rec.route, 'review');
    assert.equal(withThreads.route, 'request-changes');
    assert.equal(withThreads.copilotRequestNeeded, true);
  });

  it('counts a review as covering the head only when its commit is the head', () => {
    const at = (reviews, patch = {}) => classify(githubRecordPatched('outsideContributor', patch, REPO, { copilot: { reviews } }), OPTIONS);
    assert.equal(at([review(HEAD)]).copilotReviewedHead, true);
    assert.equal(at([review(HEAD)]).copilotRequestNeeded, false);
    assert.equal(at([review(OLD)]).copilotReviewedHead, false);
    assert.equal(at([review(OLD)]).copilotRequestNeeded, true);
    // No usable commit id: not a review of the current head.
    for (const commitOid of [null, undefined, '']) assert.equal(at([review(commitOid)]).copilotReviewedHead, false, String(commitOid));
    // Only Copilot's own review counts.
    assert.equal(at([review(HEAD, { login: 'some-person' })]).copilotReviewedHead, false);
    assert.equal(githubRecordPatched('outsideContributor', {}).copilotReviewedHead, false, 'no Copilot data means not reviewed');
  });

  it('is not fooled by a rebased or backdated head commit, which the old time comparison got wrong', () => {
    // The head commit is backdated to before the review, so a time comparison called an older review current.
    const backdated = { commits: [{ oid: HEAD, committedDate: '2026-11-01T00:00:00Z', messageHeadline: 'Rebased' }] };
    const onOldCommit = githubRecordPatched('outsideContributor', backdated, REPO, { copilot: { reviews: [review(OLD, { submittedAt: '2026-12-01T00:00:00Z' })] } });
    assert.equal(onOldCommit.copilotReviewedHead, false, 'a review of an earlier commit is not a review of this head, whatever the dates say');
    // The review is of the head, though dated before the head commit (clock skew, a rebase): still current.
    const skewed = { commits: [{ oid: HEAD, committedDate: '2026-12-20T00:00:00Z', messageHeadline: 'Late' }] };
    const onHead = githubRecordPatched('outsideContributor', skewed, REPO, { copilot: { reviews: [review(HEAD, { submittedAt: '2026-12-01T00:00:00Z' })] } });
    assert.equal(onHead.copilotReviewedHead, true);
  });

  it('does not ask when Copilot is already a requested reviewer', () => {
    const viaGh = classify(githubRecordPatched('outsideContributor', { reviewRequests: [{ __typename: 'Bot', login: 'copilot-pull-request-reviewer' }] }), OPTIONS);
    const viaGraphql = classify(githubRecordPatched('outsideContributor', {}, REPO, { copilot: { reviews: [], requested: ['copilot-pull-request-reviewer'] } }), OPTIONS);
    for (const rec of [viaGh, viaGraphql]) {
      assert.equal(rec.copilotRequested, true);
      assert.equal(rec.copilotRequestNeeded, false);
    }
  });

  it('never asks for a draft, a bot\'s PR, another route, or a repository outside the swarm\'s scope', () => {
    assert.equal(classify(githubRecordPatched('draftIdle', {}), OPTIONS).copilotRequestNeeded, false);
    assert.equal(classify(githubRecordPatched('approvedClean', {}), OPTIONS).copilotRequestNeeded, false, 'an approved PR routes to merge or skip');
    const bot = classify({ ...githubRecordPatched('outsideContributor', {}), author: 'some-tool[bot]' }, OPTIONS);
    assert.equal(bot.copilotRequestNeeded, false);
    const outside = classify(githubRecordPatched('outsideContributor', {}), { ...OPTIONS, scope: { statusOf: () => ({ status: 'ignored', reason: 'x' }) } });
    assert.equal(outside.copilotRequestNeeded, false);
  });
});

describe('Copilot\'s reviews are read from GraphQL with their commit ids', () => {
  const HEAD = githubRecordPatched('outsideContributor', {}).head;
  const page = (nodes, { hasPreviousPage = false, startCursor = null, requests = [] } = {}) => ({
    data: { repository: { pullRequest: {
      headRefOid: HEAD,
      reviewRequests: { nodes: requests.map((login) => ({ requestedReviewer: { __typename: 'Bot', login } })) },
      reviews: { pageInfo: { hasPreviousPage, startCursor }, nodes },
    } } },
  });
  const node = (login, oid) => ({ author: { login }, submittedAt: '2026-12-01T00:00:00Z', commit: oid === undefined ? null : { oid } });

  it('finds a review of the head, newest first, and the requested reviewers', async () => {
    const state = await fetchCopilotState(REPO, 12, async () => page([node('a', 'x'), node('copilot-pull-request-reviewer', HEAD)], { requests: ['copilot-pull-request-reviewer'] }));
    assert.equal(state.reviews[0].commitOid, HEAD);
    assert.deepEqual(state.requested, ['copilot-pull-request-reviewer']);
    assert.equal(githubRecordPatched('outsideContributor', {}, REPO, { copilot: state }).copilotReviewedHead, true);
  });

  it('pages back through older reviews until it finds one of the head, and stops there', async () => {
    const calls = [];
    const pages = [
      page([node('someone', 'x')], { hasPreviousPage: true, startCursor: 'c1' }),
      page([node('copilot-pull-request-reviewer', HEAD)], { hasPreviousPage: true, startCursor: 'c2' }),
      page([node('other', 'y')]),
    ];
    const state = await fetchCopilotState(REPO, 12, async (args) => { calls.push(args); return pages[calls.length - 1]; });
    assert.equal(calls.length, 2, 'it stops at the page that holds the match');
    assert.ok(calls[1].includes('before=c1'));
    assert.equal(githubRecordPatched('outsideContributor', {}, REPO, { copilot: state }).copilotReviewedHead, true);
  });

  it('treats a review with no commit as not covering the head, and gives up after the last page', async () => {
    const state = await fetchCopilotState(REPO, 12, async () => page([node('copilot-pull-request-reviewer', undefined)]));
    assert.equal(state.reviews[0].commitOid, null);
    assert.equal(githubRecordPatched('outsideContributor', {}, REPO, { copilot: state }).copilotReviewedHead, false);
    let pages = 0;
    await fetchCopilotState(REPO, 12, async () => { pages++; return page([node('x', 'y')], { hasPreviousPage: true, startCursor: 'c' }); });
    assert.ok(pages <= 10, 'the walk is capped');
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

  it('is allowed for any non-draft GitHub PR from a person, in scope and in the review or request-changes route, that Copilot has neither reviewed nor been asked to review', () => {
    const own = classify(githubRecordPatched('outsideContributor', {}), OPTIONS);
    for (const rec of [forkRecord(), own, { ...own, route: 'request-changes' }]) assert.doesNotThrow(() => assertCopilotRequestAllowed(rec));
    for (const patch of [
      { copilotReviewedHead: true }, { copilotRequested: true }, { route: 'merge' }, { route: 'update' }, { isDraft: true },
      { writesAllowed: false }, { provider: 'gitlab' }, { author: 'some-tool[bot]' }, { author: undefined },
    ]) {
      assert.throws(() => assertCopilotRequestAllowed({ ...own, ...patch }), WriteShapeError, JSON.stringify(patch));
    }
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

  it('is issued for a PR that is not a fork, and refused for a draft or a bot\'s PR', async () => {
    const calls = [];
    const runner = async (inv) => { calls.push(inv); return 'requested'; };
    const own = classify(githubRecordPatched('outsideContributor', {}), OPTIONS);
    assert.equal((await perform(args(await recordFile(own)), { writes: 'review', runner })).code, EXIT.OK);
    assert.equal(calls.length, 1);
    for (const patch of [{ isDraft: true }, { author: 'some-tool[bot]' }]) {
      await assert.rejects(perform(args(await recordFile({ ...own, ...patch }), '3333333333333333333333333333333333333333'), { writes: 'review', runner }), WriteShapeError);
    }
    assert.equal(calls.length, 1);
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

describe('a comment is new, and a review payload never approves', () => {
  useDir();

  it('rejects editing or deleting the last comment', () => {
    for (const flag of ['--edit-last', '--delete-last', '--edit-last=true']) {
      for (const argv of [['gh', 'pr', 'comment', '12', '--repo', REPO, flag], ['gh', 'issue', 'comment', '12', '--repo', REPO, flag]]) {
        assert.throws(() => assertCommandMatchesClass('comment', { command: argv[0], args: argv.slice(1) }), /not allowed/, argv.join(' '));
      }
    }
    assert.doesNotThrow(() => assertCommandMatchesClass('comment', { command: 'gh', args: ['pr', 'comment', '12', '--repo', REPO, '--body-file', '/tmp/b.md'] }));
  });

  const reviewCall = (...extra) => ['--class', 'review', '--kind', 'review', '--sha', SHA, ...PR, '--', 'gh', 'api', '--method', 'POST', `repos/${REPO}/pulls/12/reviews`, ...extra];

  it('rejects an APPROVE event as a field or in the payload file, under the review class', async () => {
    await assert.rejects(perform(reviewCall('-f', 'event=APPROVE'), { writes: 'review' }), WriteShapeError);
    for (const event of ['APPROVE', 'approve']) {
      const file = path.join(dir, `payload-${event}.json`);
      await writeFile(file, JSON.stringify({ event, body: 'x' }));
      await assert.rejects(perform(reviewCall('--input', file), { writes: 'review' }), WriteShapeError, event);
    }
  });

  it('still posts a request-changes payload, and leaves the approval class its own approval', async () => {
    const calls = [];
    const runner = async (inv) => { calls.push(inv); return 'ok'; };
    const file = path.join(dir, 'payload.json');
    await writeFile(file, JSON.stringify({ event: 'REQUEST_CHANGES', body: 'x', comments: [] }));
    assert.equal((await perform(reviewCall('--input', file), { writes: 'review', runner })).code, EXIT.OK);
    assert.equal(calls.length, 1);
  });
});
