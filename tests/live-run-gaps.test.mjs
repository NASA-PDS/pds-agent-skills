import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CliUsageError, EXIT, run } from '../static/marketplace/skills/triaging-open-prs/scripts/ledger-cli.mjs';
import { LedgerError, validateVerdict } from '../static/marketplace/skills/triaging-open-prs/scripts/ledger.mjs';
import { classify } from '../static/marketplace/skills/triaging-open-prs/scripts/triage-prs.mjs';
import {
  AGENTS_DIR, NOW, OPTIONS, OWN, PRODUCTS_FIXTURE, SKILL_DIR, githubRecord,
} from './helpers.mjs';

const REPO = 'example-org/example-app';
const SHA = '1111111111111111111111111111111111111111';
const PR = ['--provider', 'github', '--repo', REPO, '--number', '12'];
const read = (...segments) => readFile(path.join(...segments), 'utf8');

let dir;
beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), 'pr-swarm-gaps-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const missing = () => path.join(dir, 'does', 'not', 'exist', 'state');
const exists = (file) => stat(file).then(() => true, (err) => {
  if (err.code === 'ENOENT') return false;
  throw err;
});

describe('#78 a state directory that does not exist yet', () => {
  const ctx = (state, extra = {}) => ({
    env: { PR_SWARM_STATE_DIR: state, PR_SWARM_PRODUCTS_FILE: PRODUCTS_FIXTURE, PR_SWARM_OWNERS: 'example-org', ...(extra.writes ? { PR_SWARM_WRITES: extra.writes } : {}) },
    now: () => NOW,
    runner: async () => 'https://example.com/posted/1',
  });

  it('reads as an empty ledger, and reading does not create it', async () => {
    const state = missing();
    const shown = JSON.parse((await run(['show', ...PR], ctx(state))).out);
    assert.deepEqual(shown.comments, []);
    assert.equal(shown.roundTrips, 0);
    assert.equal((await run(['should-post', ...PR, '--kind', 'review', '--sha', SHA], ctx(state))).code, EXIT.OK);
    assert.equal((await run(['should-remind', ...PR, '--last-activity', new Date(NOW).toISOString()], ctx(state))).code, EXIT.NO);
    assert.equal(await exists(path.join(dir, 'does')), false, 'a read creates nothing');
  });

  it('is created, with its subdirectories, by the first write to a ledger', async () => {
    const state = missing();
    assert.equal((await run(['record-comment', ...PR, '--kind', 'review', '--sha', SHA], ctx(state))).code, EXIT.OK);
    assert.equal((await run(['round-trip', ...PR], ctx(state))).out, '1');
    const shown = JSON.parse((await run(['show', ...PR], ctx(state))).out);
    assert.equal(shown.comments.length, 1);
  });

  it('is created by a gated comment, which records itself', async () => {
    const state = missing();
    const comment = ['perform', '--class', 'comment', '--kind', 'ping-author', '--sha', SHA, ...PR,
      '--', 'gh', 'pr', 'comment', '12', '--repo', REPO, '--body-file', '/tmp/body.md'];
    assert.equal((await run(comment, ctx(state, { writes: 'comment' }))).code, EXIT.OK);
    assert.equal((await run(comment, ctx(state, { writes: 'comment' }))).code, EXIT.NO, 'the second run finds what the first recorded');
  });

  it('is created by the open questions and by the run summary', async () => {
    const state = missing();
    assert.equal((await run(['question-add', '--key', 'k', '--text', 'Is this fine?'], ctx(state))).out, 'asked: 1');
    const input = path.join(dir, 'input.json');
    await writeFile(input, JSON.stringify({ prs: [], blocked: [] }));
    const summary = await run(['summary-write', '--input', input], ctx(path.join(dir, 'elsewhere', 'state')));
    assert.equal(summary.code, EXIT.OK);
    assert.match(summary.out, /saved: .*summary-/);
  });

  it('is created by the first fetch of the products file', async () => {
    const { loadScopeConfig } = await import('../static/marketplace/skills/triaging-open-prs/scripts/scope.mjs');
    const state = missing();
    await loadScopeConfig({ PR_SWARM_STATE_DIR: state }, { fetchText: async () => readFile(PRODUCTS_FIXTURE, 'utf8') });
    assert.equal(await exists(path.join(state, 'pds-products.yaml')), true);
  });
});

describe('#74 get-record reads one PR\'s record from the triage output file', () => {
  const ctx = { env: {} }; // reading a record needs no state directory
  const wrapper = async (...records) => {
    const file = path.join(dir, 'triage.json');
    await writeFile(file, JSON.stringify({ generatedAt: new Date(NOW).toISOString(), total: records.length, records }));
    return file;
  };

  it('prints the record of the PR the locator names', async () => {
    const mine = classify(githubRecord('approvedClean'), OWN);
    const other = { ...classify(githubRecord('approvedBlocked'), OWN), number: 99 };
    const file = await wrapper(other, mine);
    const result = await run(['get-record', '--record-file', file, ...PR], ctx);
    assert.equal(result.code, EXIT.OK);
    const printed = JSON.parse(result.out);
    assert.equal(printed.number, 12);
    assert.equal(printed.route, 'merge');
    assert.equal(printed.head, SHA);
  });

  it('prints a file that is already one record as it is, with no locator', async () => {
    const file = path.join(dir, 'record.json');
    await writeFile(file, JSON.stringify(classify(githubRecord('approvedClean'), OWN)));
    assert.equal(JSON.parse((await run(['get-record', '--record-file', file], ctx)).out).number, 12);
  });

  it('says so when the file has no record for the PR, needs the locator for a triage file, and needs a readable file', async () => {
    const file = await wrapper(classify(githubRecord('approvedClean'), OWN));
    await assert.rejects(run(['get-record', '--record-file', file, '--provider', 'github', '--repo', REPO, '--number', '77'], ctx), /no record for example-org\/example-app#77/);
    await assert.rejects(run(['get-record', '--record-file', file], ctx), /--provider is required/);
    await assert.rejects(run(['get-record', '--record-file', path.join(dir, 'missing.json'), ...PR], ctx), CliUsageError);
    await assert.rejects(run(['get-record', ...PR], ctx), CliUsageError);
  });
});

describe('#75 the verdict file may carry notes', () => {
  const verdict = (extra = {}) => ({
    pr: `${REPO}#12`, verdict: 'pass', headSha: SHA, findings: [], ...extra,
  });

  it('accepts a notes string and does not let it change what the gate reads', () => {
    const plain = validateVerdict(verdict());
    const noted = validateVerdict(verdict({ notes: 'S4 could not be confirmed: SonarCloud was unreachable.' }));
    assert.deepEqual(noted, plain);
  });

  it('rejects notes that are not a string', () => {
    for (const notes of [42, ['a'], { a: 1 }, null, true]) {
      assert.throws(() => validateVerdict(verdict({ notes })), LedgerError, JSON.stringify(notes));
    }
  });

  it('still merges with a verdict file that carries notes', async () => {
    const record = { ...classify(githubRecord('approvedClean'), OWN), verifierVerdict: 'pass', verifierHead: SHA };
    const recordFile = path.join(dir, 'record.json');
    const verdictFile = path.join(dir, 'verdict.json');
    await writeFile(recordFile, JSON.stringify(classify(githubRecord('approvedClean'), OWN)));
    await writeFile(verdictFile, JSON.stringify(verdict({ notes: 'a caveat' })));
    const merge = ['guard-merge', '--record-file', recordFile, '--verdict-file', verdictFile, '--', 'gh', 'pr', 'merge', String(record.number), '--repo', REPO, '--squash'];
    const result = await run(merge, { env: { PR_SWARM_STATE_DIR: dir, PR_SWARM_PRODUCTS_FILE: PRODUCTS_FIXTURE, PR_SWARM_OWNERS: 'example-org' } });
    assert.equal(result.code, EXIT.OK);
  });
});

describe('#75 what the agents and the standards promise about the live-run gaps', () => {
  it('has the verifier read SonarCloud with curl, never WebFetch, and treat an unreadable API as unconfirmed', async () => {
    const verifier = await read(AGENTS_DIR, 'pr-verifier', 'AGENT.md');
    const tools = verifier.match(/^tools:\s*(.+)$/m)[1].split(',').map((t) => t.trim());
    assert.ok(tools.includes('Bash'));
    assert.ok(!tools.includes('WebFetch'), 'WebFetch gets HTTP 403 from SonarCloud');
    for (const endpoint of ['api/qualitygates/project_status', 'api/measures/component', 'api/issues/search']) {
      assert.match(verifier, new RegExp(`curl -s "https://sonarcloud.io/${endpoint}`), endpoint);
    }
    assert.match(verifier, /missing means SonarCloud has no coverage data/);
    assert.match(verifier, /S4 is unconfirmed: list it under `warnings`[^.]*never under `passed`/);
    assert.match(await read(SKILL_DIR, 'standards.md'), /S4 is unconfirmed: a warning with the reason, never a pass/);
  });

  it('keeps coverage a judgment: standards.md names no minimum coverage number', async () => {
    const standards = await read(SKILL_DIR, 'standards.md');
    assert.match(standards, /no minimum coverage number, and the developer handbook will decide/);
    const e2 = standards.split('\n').find((line) => line.startsWith('| E2 |'));
    assert.doesNotMatch(e2, /\d+\s*%|percent/i);
  });

  it('documents the review payload, the closing line, and the whole-PR finding in pr-review', async () => {
    const review = await read(AGENTS_DIR, 'pr-review', 'AGENT.md');
    assert.match(review, /gh api --method POST repos\/<owner>\/<repo>\/pulls\/<n>\/reviews --input <file>/);
    for (const field of ['"commit_id"', '"event": "REQUEST_CHANGES"', '"body"', '"comments"', '"path"', '"line"', '"side": "RIGHT"']) {
      assert.ok(review.includes(field), field);
    }
    assert.match(review, /Posted by an agent working for @USER\./);
    assert.match(review, /"file": "\(PR\)"[^.]*"line": 0/);
    assert.match(review, /"method": "read directly"/);
    assert.match(review, /tiny \(about 50 changed lines or fewer\)/);
  });

  it('has every agent that needs one PR\'s record read it with get-record', async () => {
    for (const agent of ['pr-triage', 'pr-review', 'pr-verifier']) {
      assert.match(await read(AGENTS_DIR, agent, 'AGENT.md'), /ledger-cli\.mjs get-record --record-file "\$OUT_FILE"/, agent);
    }
  });

  it('documents notes, the whole-PR finding, and the missing state directory in the contract', async () => {
    const skill = await read(SKILL_DIR, 'SKILL.md');
    const standards = await read(SKILL_DIR, 'standards.md');
    assert.match(standards, /"notes": "optional/);
    assert.match(standards, /ignore it/);
    assert.match(standards, /names no file and line/);
    assert.match(skill, /may carry an optional `notes` string/);
    assert.match(skill, /The directory does not have to exist/);
    assert.match(skill, /\| `get-record` \|/);
  });
});
