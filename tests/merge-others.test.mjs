import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { classify } from '../static/marketplace/skills/triaging-open-prs/scripts/triage-prs.mjs';
import { EXIT, run } from '../static/marketplace/skills/triaging-open-prs/scripts/ledger-cli.mjs';
import {
  MergeGuardError, MergeNeedsOptInError, createWriteGate, guardMerge, mergeOthersEnabled,
} from '../static/marketplace/skills/triaging-open-prs/scripts/ledger.mjs';
import {
  AGENTS_DIR, NOW, OPTIONS, OWN, PRODUCTS_FIXTURE, SKILL_DIR, githubRecord,
} from './helpers.mjs';

// The swarm may approve another author's PR, but merges it only when the user started the run with
// PR_SWARM_MERGE_OTHERS=1. The user's own PRs follow the usual merge gate.

const CLI = path.join(SKILL_DIR, 'scripts', 'ledger-cli.mjs');
const execFileAsync = promisify(execFile);
const SHA = '1111111111111111111111111111111111111111';
const PR = ['--provider', 'github', '--repo', 'example-org/example-app', '--number', '12'];
const mergeCmd = ['--', 'gh', 'pr', 'merge', '12', '--repo', 'example-org/example-app', '--squash'];
const approveCmd = ['--', 'gh', 'pr', 'review', '12', '--repo', 'example-org/example-app', '--approve'];
const mergeInvocation = { command: 'gh', args: ['pr', 'merge', '12', '--repo', 'example-org/example-app', '--squash'] };

let dir;
function useDir() {
  beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), 'pr-swarm-others-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
}

const withVerdict = (record) => ({ ...record, verifierVerdict: 'pass', verifierHead: SHA, verifierPr: 'example-org/example-app#12' });
const theirs = () => withVerdict(classify(githubRecord('approvedClean'), OPTIONS));
const mine = () => withVerdict(classify(githubRecord('approvedClean'), OWN));

async function recordFile(record) {
  const file = path.join(dir, 'record.json');
  await writeFile(file, JSON.stringify(record));
  return file;
}
async function verdictFile() {
  const file = path.join(dir, 'verdict.json');
  await writeFile(file, JSON.stringify({
    pr: 'example-org/example-app#12', standardsVersion: '0.2.0', verdict: 'pass', headSha: SHA, findings: [],
  }));
  return file;
}

function perform(args, { env = {}, runner = async () => 'ok', refresh = async (record) => record } = {}) {
  return run(['perform', ...args], {
    env: { PR_SWARM_STATE_DIR: dir, PR_SWARM_PRODUCTS_FILE: PRODUCTS_FIXTURE, PR_SWARM_OWNERS: 'example-org', ...env },
    runner, refresh, now: () => NOW,
  });
}

async function cli(env, ...args) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], {
      env: { PATH: process.env.PATH, PR_SWARM_STATE_DIR: dir, PR_SWARM_PRODUCTS_FILE: PRODUCTS_FIXTURE, PR_SWARM_OWNERS: 'example-org', ...env },
    });
    return { code: 0, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err) {
    if (typeof err.code !== 'number') throw err;
    return { code: err.code, stdout: err.stdout.trim(), stderr: err.stderr.trim() };
  }
}

describe('merging another author\'s PR needs PR_SWARM_MERGE_OTHERS=1: the guard', () => {
  it('has its own error type and exit code, apart from a failed check and a failed command', () => {
    assert.ok(new MergeNeedsOptInError('x') instanceof MergeGuardError);
    assert.equal(EXIT.MERGE_OPT_IN, 15);
    const others = Object.entries(EXIT).filter(([name]) => name !== 'MERGE_OPT_IN').map(([, code]) => code);
    assert.ok(!others.includes(EXIT.MERGE_OPT_IN));
  });

  it('only the exact value 1 turns it on', () => {
    assert.equal(mergeOthersEnabled({ PR_SWARM_MERGE_OTHERS: '1' }), true);
    for (const value of ['true', '0', '', 'yes', ' 1']) assert.equal(mergeOthersEnabled({ PR_SWARM_MERGE_OTHERS: value }), false, value);
    assert.equal(mergeOthersEnabled({}), false);
  });

  it('refuses another author\'s PR without the opt-in, allows it with, and never asks for it on the user\'s own', () => {
    assert.throws(() => guardMerge(mergeInvocation, theirs()), MergeNeedsOptInError);
    assert.throws(() => guardMerge(mergeInvocation, theirs(), { mergeOthers: false }), /PR_SWARM_MERGE_OTHERS=1 at the start of the run/);
    assert.doesNotThrow(() => guardMerge(mergeInvocation, theirs(), { mergeOthers: true }));
    assert.doesNotThrow(() => guardMerge(mergeInvocation, mine()));
  });

  it('counts a record that does not say whose PR it is as another author\'s', () => {
    const { mine: _dropped, ...unknown } = mine();
    assert.throws(() => guardMerge(mergeInvocation, unknown), MergeNeedsOptInError);
  });

  it('with the opt-in, the usual gate still applies', () => {
    const blocked = withVerdict(classify(githubRecord('approvedBlocked'), OPTIONS));
    assert.throws(() => guardMerge(mergeInvocation, blocked, { mergeOthers: true }), (err) => err instanceof MergeGuardError && !(err instanceof MergeNeedsOptInError));
    assert.throws(() => guardMerge(mergeInvocation, { ...theirs(), verifierVerdict: 'block' }, { mergeOthers: true }), MergeGuardError);
  });
});

describe('merging another author\'s PR needs PR_SWARM_MERGE_OTHERS=1: the write gate', () => {
  it('refuses the merge even with merge enabled, and never runs it', async () => {
    const calls = [];
    const gate = createWriteGate({ enabled: ['merge'], runner: async (inv) => { calls.push(inv); return 'merged'; } });
    await assert.rejects(gate.perform('merge', mergeInvocation, theirs()), MergeNeedsOptInError);
    assert.equal(calls.length, 0);
  });

  it('refuses it in a dry run too, so nobody plans a merge that is left to the user', async () => {
    const gate = createWriteGate({ enabled: [], runner: async () => 'x' });
    await assert.rejects(gate.perform('merge', mergeInvocation, theirs()), MergeNeedsOptInError);
  });

  it('merges with the opt-in, and the user\'s own PR without it', async () => {
    const calls = [];
    const runner = async (inv) => { calls.push(inv); return 'merged'; };
    const optedIn = createWriteGate({ enabled: ['merge'], runner, mergeOthers: true });
    assert.equal((await optedIn.perform('merge', mergeInvocation, theirs())).executed, true);
    const plain = createWriteGate({ enabled: ['merge'], runner });
    assert.equal((await plain.perform('merge', mergeInvocation, mine())).executed, true);
    assert.equal(calls.length, 2);
  });

  it('an approval is unaffected', async () => {
    const calls = [];
    const gate = createWriteGate({ enabled: ['approval'], runner: async (inv) => { calls.push(inv); return 'ok'; } });
    const outcome = await gate.perform('approval', { command: 'gh', args: ['pr', 'review', '12', '--repo', 'example-org/example-app', '--approve'] }, theirs());
    assert.equal(outcome.executed, true);
    assert.equal(calls.length, 1);
  });
});

describe('merging another author\'s PR needs PR_SWARM_MERGE_OTHERS=1: the command line', () => {
  useDir();

  it('perform --class merge exits 15 for another author\'s PR even with merge in PR_SWARM_WRITES', async () => {
    const calls = [];
    const file = await recordFile(theirs());
    await assert.rejects(
      perform(['--class', 'merge', '--record-file', file, '--verdict-file', await verdictFile(), ...mergeCmd],
        { env: { PR_SWARM_WRITES: 'merge' }, runner: async (inv) => { calls.push(inv); return 'merged'; } }),
      MergeNeedsOptInError,
    );
    assert.equal(calls.length, 0);
  });

  it('exits 15 with a message that names the opt-in, and runs nothing', async () => {
    const file = await recordFile(theirs());
    const result = await cli({ PR_SWARM_WRITES: 'merge' }, 'perform', '--class', 'merge', '--record-file', file, '--verdict-file', await verdictFile(), ...mergeCmd);
    assert.equal(result.code, 15);
    assert.match(result.stderr, /PR_SWARM_MERGE_OTHERS=1 at the start of the run/);
    assert.match(result.stderr, /left to the user/);
  });

  it('merges another author\'s PR when the run was started with the opt-in', async () => {
    const calls = [];
    const file = await recordFile(theirs());
    const result = await perform(['--class', 'merge', '--record-file', file, '--verdict-file', await verdictFile(), ...mergeCmd],
      { env: { PR_SWARM_WRITES: 'merge', PR_SWARM_MERGE_OTHERS: '1' }, runner: async (inv) => { calls.push(inv); return 'merged'; } });
    assert.equal(result.code, EXIT.OK);
    assert.equal(calls.length, 1);
    const wrong = await recordFile(theirs());
    await assert.rejects(
      perform(['--class', 'merge', '--record-file', wrong, '--verdict-file', await verdictFile(), ...mergeCmd],
        { env: { PR_SWARM_WRITES: 'merge', PR_SWARM_MERGE_OTHERS: 'true' } }),
      MergeNeedsOptInError,
    );
  });

  it('leaves the user\'s own PR alone, including after a refresh that cannot tell whose PR it is', async () => {
    const calls = [];
    const file = await recordFile(mine());
    // The refresh classifies without knowing the user, so its record says mine: false.
    const refresh = async () => classify(githubRecord('approvedClean'), OPTIONS);
    const result = await perform(['--class', 'merge', '--record-file', file, '--verdict-file', await verdictFile(), ...mergeCmd],
      { env: { PR_SWARM_WRITES: 'merge' }, runner: async (inv) => { calls.push(inv); return 'merged'; }, refresh });
    assert.equal(result.code, EXIT.OK);
    assert.equal(calls.length, 1);
  });

  it('guard-merge enforces the same rule', async () => {
    const file = await recordFile(theirs());
    const verdict = await verdictFile();
    assert.equal((await cli({}, 'guard-merge', '--record-file', file, '--verdict-file', verdict, ...mergeCmd)).code, 15);
    assert.equal((await cli({ PR_SWARM_MERGE_OTHERS: '1' }, 'guard-merge', '--record-file', file, '--verdict-file', verdict, ...mergeCmd)).code, EXIT.OK);
    const own = await recordFile(mine());
    assert.equal((await cli({}, 'guard-merge', '--record-file', own, '--verdict-file', verdict, ...mergeCmd)).code, EXIT.OK);
  });

  it('merge-allowed says whether the merge is the swarm\'s to make, before any verdict exists', async () => {
    const file = await recordFile(classify(githubRecord('approvedClean'), OPTIONS));
    const left = await cli({}, 'merge-allowed', '--record-file', file, ...PR);
    assert.equal(left.code, 15);
    assert.match(left.stderr, /left to the user/);
    assert.equal((await cli({ PR_SWARM_MERGE_OTHERS: '1' }, 'merge-allowed', '--record-file', file, ...PR)).code, EXIT.OK);
    const own = await recordFile(classify(githubRecord('approvedClean'), OWN));
    assert.match((await cli({}, 'merge-allowed', '--record-file', own, ...PR)).stdout, /your own PR/);
  });

  it('an approval still works for another author\'s PR', async () => {
    const calls = [];
    const file = await recordFile(theirs());
    const result = await perform(['--class', 'approval', '--record-file', file, ...PR, '--kind', 'approval', '--sha', SHA, ...approveCmd],
      { env: { PR_SWARM_WRITES: 'approval' }, runner: async (inv) => { calls.push(inv); return 'ok'; } });
    assert.equal(result.code, EXIT.OK);
    assert.equal(calls.length, 1);
  });
});

describe('merging another author\'s PR needs PR_SWARM_MERGE_OTHERS=1: what the agents and docs say', () => {
  const read = (...parts) => readFile(path.join(...parts), 'utf8');

  it('SKILL.md states the rule in the approvals section, the merge gate, and the exit codes', async () => {
    const skill = await read(SKILL_DIR, 'SKILL.md');
    assert.match(skill, /PR_SWARM_MERGE_OTHERS=1/);
    assert.match(skill, /merge-allowed/);
    assert.match(skill, /approved; merge left to the user/);
    assert.match(skill, /approved, waiting for your go-ahead to merge/);
    assert.match(skill, /\b15\b[^\n]*PR_SWARM_MERGE_OTHERS|PR_SWARM_MERGE_OTHERS[^\n]*\b15\b/);
  });

  it('pr-review, pr-triage, and pr-team-manager tell the agents not to merge and not to set the variable', async () => {
    for (const name of ['pr-review', 'pr-triage', 'pr-team-manager']) {
      const text = await read(AGENTS_DIR, name, 'AGENT.md');
      assert.match(text, /PR_SWARM_MERGE_OTHERS/, name);
      assert.match(text, /go-ahead to merge|merge left to the user/, name);
    }
    for (const name of ['pr-review', 'pr-triage']) {
      const text = await read(AGENTS_DIR, name, 'AGENT.md');
      assert.match(text, /merge-allowed/, name);
      assert.match(text, /never set/i, name);
    }
  });
});
