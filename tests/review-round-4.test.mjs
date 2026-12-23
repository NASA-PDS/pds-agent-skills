import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  MergeGuardError, WriteShapeError, createWriteGate, guardMerge,
} from '../static/marketplace/skills/triaging-open-prs/scripts/ledger.mjs';
import { SCOPE, ownerOf, ownersFrom, scopeFrom } from '../static/marketplace/skills/triaging-open-prs/scripts/scope.mjs';
import { latestApprovalTime, classify } from '../static/marketplace/skills/triaging-open-prs/scripts/triage-prs.mjs';
import { parseProductsConfig } from '../static/marketplace/skills/shared-resources/products-config.mjs';
import { OWN, githubRecord } from './helpers.mjs';

const REPO = 'example-org/example-app';
const mergeInvocation = { command: 'gh', args: ['pr', 'merge', '12', '--repo', REPO, '--squash'] };

describe('a verdict must name its PR, whichever way it is given', () => {
  const rec = classify(githubRecord('approvedClean'), OWN);
  const withVerdict = (extra) => ({ ...rec, verifierVerdict: 'pass', verifierHead: rec.head, ...extra });

  it('refuses a merge whose verdict carries no PR, or another PR', () => {
    assert.throws(() => guardMerge(mergeInvocation, withVerdict({})), MergeGuardError);
    assert.throws(() => guardMerge(mergeInvocation, withVerdict({ verifierPr: `${REPO}#13` })), MergeGuardError);
    assert.doesNotThrow(() => guardMerge(mergeInvocation, withVerdict({ verifierPr: `${REPO}#12` })));
  });
});

describe('a push to someone else\'s PR fails closed', () => {
  it('needs the verdict when the record does not say whose PR it is', () => {
    const push = { command: 'git', args: ['push', 'origin', 'feature/retry-backoff'] };
    const gate = createWriteGate({ enabled: [], runner: async () => 'x' });
    const record = { headRef: 'feature/retry-backoff', repo: REPO, number: 12, head: 'a'.repeat(40) };
    assert.throws(() => gate.check('push', push, record), WriteShapeError);
    assert.doesNotThrow(() => gate.check('push', push, { ...record, mine: true }));
  });
});

describe('no write may carry a host override', () => {
  it('rejects --hostname on any write, with either form', () => {
    const gate = createWriteGate({ enabled: ['comment'], runner: async () => 'x' });
    for (const extra of [['--hostname', 'other.example'], ['--hostname=other.example']]) {
      const invocation = { command: 'gh', args: ['pr', 'comment', '12', '--repo', REPO, '--body-file', '/tmp/b.md', ...extra] };
      assert.throws(() => gate.check('comment', invocation, {}), /--hostname is not allowed/);
    }
  });
});

describe('scope checks the owner as well as the name', () => {
  const config = parseProductsConfig('forked_repositories:\n  - example-fork\nproducts:\n  app:\n    repositories:\n      - example-app\n  tool:\n    ignore: true\n    repositories:\n      - example-tool\n');
  const scope = scopeFrom(config, { owners: new Set(['nasa-pds']) });

  it('serves a repository of the PDS EN owner and no other owner\'s repository of the same name', () => {
    assert.equal(scope.statusOf('NASA-PDS/example-app').status, SCOPE.IN);
    assert.equal(scope.statusOf('github.com/NASA-PDS/example-app').status, SCOPE.IN);
    assert.equal(scope.statusOf('evil-owner/example-app').status, SCOPE.UNKNOWN);
    assert.equal(scope.statusOf('example-app').status, SCOPE.UNKNOWN, 'a bare name has no owner');
    assert.throws(() => scope.assertWritable('evil-owner/example-app'), /PDS EN owners/);
    assert.doesNotThrow(() => scope.assertWritable('nasa-pds/example-app'));
  });

  it('reads the owners from PR_SWARM_OWNERS, defaulting to nasa-pds', () => {
    assert.deepEqual([...ownersFrom({})], ['nasa-pds']);
    assert.deepEqual([...ownersFrom({ PR_SWARM_OWNERS: 'a, B' })], ['a', 'b']);
    assert.equal(ownerOf('https://github.com/NASA-PDS/x.git'), 'nasa-pds');
  });
});

describe('an approval by an automation account does not count', () => {
  const at = '2026-01-02T00:00:00Z';
  it('ignores bots, apps, Copilot, and unknown authors', () => {
    const review = (login, time = at) => ({ state: 'APPROVED', submittedAt: time, author: login === undefined ? undefined : { login } });
    assert.equal(latestApprovalTime([review('some-bot[bot]'), review('app/helper'), review('copilot-pull-request-reviewer'), review(undefined)]), null);
    assert.equal(latestApprovalTime([review('alice-dev', '2026-01-01T00:00:00Z'), review('dependabot[bot]')]), '2026-01-01T00:00:00Z');
  });
});
