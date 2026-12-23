import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseProductsConfig } from '../static/marketplace/skills/shared-resources/products-config.mjs';
import { TriageArgumentError, classify, parseArgs } from '../static/marketplace/skills/triaging-open-prs/scripts/triage-prs.mjs';
import { renewFileLock } from '../static/marketplace/skills/triaging-open-prs/scripts/file-lock.mjs';
import { MergeGuardError, createWriteGate } from '../static/marketplace/skills/triaging-open-prs/scripts/ledger.mjs';
import { OWN, githubRecord } from './helpers.mjs';

describe('products file: the fork list may carry a trailing comment', () => {
  it('reads forked_repositories with and without a comment on the key line', () => {
    for (const key of ['forked_repositories:', 'forked_repositories:   ', 'forked_repositories: # forks of other projects']) {
      const parsed = parseProductsConfig(`${key}\n  - Example-Fork\nproducts:\n  app:\n    repositories:\n      - example-app\n`);
      assert.ok(parsed.forked.has('example-fork'), key);
    }
  });
});

describe('triage arguments: a flag needs a real value', () => {
  it('rejects a missing value and a flag in the value\'s place', () => {
    assert.throws(() => parseArgs(['--owner', '--no-gitlab', '--me', 'a']), TriageArgumentError);
    assert.throws(() => parseArgs(['--me', 'a', '--repo']), TriageArgumentError);
    assert.throws(() => parseArgs(['--me', 'a', '--repo', '--no-gitlab']), TriageArgumentError);
    assert.throws(() => parseArgs(['--me', 'a', '--stale-days']), TriageArgumentError);
  });

  it('still reads valid flags', () => {
    const args = parseArgs(['--me', 'a', '--repo', 'x/y', '--repo', 'x/z', '--stale-days', '7', '--no-gitlab']);
    assert.deepEqual(args.repos, ['x/y', 'x/z']);
    assert.equal(args.staleDays, 7);
    assert.equal(args.gitlab, false);
  });
});

describe('lock renewal reports the lock as lost when it is not this run\'s', () => {
  let dir;
  beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), 'pr-swarm-renew-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it('renews its own lock and leaves another run\'s alone', async () => {
    const lockFile = path.join(dir, 'x.lock');
    await writeFile(lockFile, 'token-a');
    assert.equal(await renewFileLock({ lockFile, token: 'token-a' }), true);
    assert.equal(await renewFileLock({ lockFile, token: 'token-b' }), false);
    assert.equal(await renewFileLock({ lockFile: path.join(dir, 'missing.lock'), token: 'token-a' }), false);
  });
});

describe('the merge guard runs in a dry run too', () => {
  const invocation = { command: 'gh', args: ['pr', 'merge', '12', '--repo', 'example-org/example-app', '--squash'] };

  it('refuses an invalid merge instead of reporting it as proposed', async () => {
    const gate = createWriteGate({ enabled: [], runner: async () => 'x' });
    const release = { ...classify(githubRecord('releaseByTitle'), OWN), verifierVerdict: 'pass' };
    await assert.rejects(gate.perform('merge', invocation, release), MergeGuardError);
    const noVerdict = classify(githubRecord('approvedClean'), OWN);
    await assert.rejects(gate.perform('merge', invocation, noVerdict), MergeGuardError);
  });

  it('still reports a valid merge as a dry run', async () => {
    const gate = createWriteGate({ enabled: [], runner: async () => 'x' });
    const classified = classify(githubRecord('approvedClean'), OWN);
    const record = {
      ...classified, verifierVerdict: 'pass', verifierHead: classified.head, verifierPr: 'example-org/example-app#12',
    };
    const outcome = await gate.perform('merge', invocation, record);
    assert.equal(outcome.dryRun, true);
  });
});
