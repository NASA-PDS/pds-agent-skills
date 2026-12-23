import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CliUsageError, run } from '../static/marketplace/skills/triaging-open-prs/scripts/ledger-cli.mjs';
import { LockLostError, withFileLock } from '../static/marketplace/skills/triaging-open-prs/scripts/file-lock.mjs';
import { postComment } from '../static/marketplace/skills/triaging-open-prs/scripts/ledger.mjs';
import { hostsFrom, ownerOf } from '../static/marketplace/skills/triaging-open-prs/scripts/scope.mjs';
import { classify } from '../static/marketplace/skills/triaging-open-prs/scripts/triage-prs.mjs';
import { OWN, githubRecord } from './helpers.mjs';

let dir;
function useDir() {
  beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), 'pr-swarm-r5-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
}

describe('a write that cannot be repeated checks the lock right before it', () => {
  useDir();

  it('withFileLock hands fn a check that fails once the lock is another run\'s', async () => {
    const lockFile = path.join(dir, 'x.lock');
    await assert.rejects(withFileLock(lockFile, async ({ assertHeld }) => {
      await assertHeld();
      await writeFile(lockFile, 'another-run');
      await assertHeld();
    }), LockLostError);
  });

  it('postComment does not write when the lock was lost before the write', async () => {
    const calls = [];
    const ledger = {
      withLock: (fn) => fn({ assertHeld: async () => { throw new LockLostError('lost'); } }),
      reload: async () => {},
      canPost: () => true,
    };
    const gate = { perform: async (...args) => { calls.push(args); return { executed: true }; } };
    await assert.rejects(postComment({
      gate, ledger, kind: 'ping-author', sha: 'a'.repeat(40), invocation: { command: 'gh', args: [] }, record: {}, now: 0,
    }), LockLostError);
    assert.equal(calls.length, 0);
  });
});

describe('a record file is bound to the locator', () => {
  useDir();

  it('rejects a single record for another PR than the locator names, and accepts the matching one', async () => {
    const file = path.join(dir, 'record.json');
    await writeFile(file, JSON.stringify(classify(githubRecord('approvedClean'), OWN)));
    const env = { PR_SWARM_STATE_DIR: dir };
    const locator = (number) => ['--provider', 'github', '--repo', 'example-org/example-app', '--number', String(number)];
    await assert.rejects(run(['get-record', '--record-file', file, ...locator(99)], { env }), CliUsageError);
    await assert.rejects(run(['get-record', '--record-file', file, '--provider', 'github', '--repo', 'example-org/other-app', '--number', '12'], { env }), CliUsageError);
    assert.equal((await run(['get-record', '--record-file', file, ...locator(12)], { env })).code, 0);
    assert.equal((await run(['get-record', '--record-file', file], { env })).code, 0);
  });
});

describe('a host prefix counts only for a host the swarm serves', () => {
  it('drops github.com and the configured GitLab host, and gives any other host no owner', () => {
    const hosts = hostsFrom({ PR_SWARM_GITLAB_HOST: 'GitLab.Example.test' });
    assert.equal(ownerOf('github.com/NASA-PDS/x', hosts), 'nasa-pds');
    assert.equal(ownerOf('gitlab.example.test/nasa-pds/x', hosts), 'nasa-pds');
    assert.equal(ownerOf('evil.example/NASA-PDS/x', hosts), '');
    assert.equal(ownerOf('evil.example/NASA-PDS/x'), '');
    assert.equal(ownerOf('https://github.com/NASA-PDS/x.git'), 'nasa-pds');
  });
});

describe('question changes are not saved by a run that lost the lock', () => {
  useDir();

  it('keeps the other run\'s questions when the lock was taken over before the save', async () => {
    const { OpenQuestions } = await import('../static/marketplace/skills/triaging-open-prs/scripts/open-questions.mjs');
    await OpenQuestions.mutate(dir, (q) => q.add({ key: 'k1', text: 'first' }, 0));
    await assert.rejects(OpenQuestions.mutate(dir, async (q) => {
      q.add({ key: 'k2', text: 'second' }, 0);
      await writeFile(path.join(dir, 'open-questions.json.lock'), 'another-run');
    }), LockLostError);
    const keys = (await OpenQuestions.load(dir)).open().map((q) => q.key);
    assert.deepEqual(keys, ['k1']);
  });
});

describe('a ledger save is not made by a run that lost the lock', () => {
  it('postComment does not save its snapshot when the lock was lost during the post', async () => {
    let held = true;
    const saves = [];
    const ledger = {
      withLock: (fn) => fn({ assertHeld: async () => { if (!held) throw new LockLostError('lost'); } }),
      reload: async () => {},
      canPost: () => true,
      recordComment: () => {},
      save: async () => { saves.push(1); },
    };
    const gate = { perform: async () => { held = false; return { executed: true, result: 'https://example.test/c' }; } };
    await assert.rejects(postComment({
      gate, ledger, kind: 'ping-author', sha: 'a'.repeat(40), invocation: { command: 'gh', args: [] }, record: {}, now: 0,
    }), LockLostError);
    assert.equal(saves.length, 0);
  });
});
