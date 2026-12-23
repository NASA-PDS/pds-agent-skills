import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseProductsConfig } from '../static/marketplace/skills/shared-resources/products-config.mjs';
import { classify, parseArgs } from '../static/marketplace/skills/triaging-open-prs/scripts/triage-prs.mjs';
import { CliUsageError, EXIT, run, scopedGate } from '../static/marketplace/skills/triaging-open-prs/scripts/ledger-cli.mjs';
import {
  MergeGuardError, WriteShapeError, createWriteGate, guardMerge,
} from '../static/marketplace/skills/triaging-open-prs/scripts/ledger.mjs';
import {
  PRODUCTS_CACHE_TTL_MS, SCOPE, ScopeError, loadScopeConfig, repoName, scopeFrom, scopeOf,
} from '../static/marketplace/skills/triaging-open-prs/scripts/scope.mjs';
import { OPTIONS, OWN, PRODUCTS_FIXTURE, githubRecord } from './helpers.mjs';

const REPO = 'example-org/example-app';
const SHA = '1111111111111111111111111111111111111111';
const DAY = 24 * 60 * 60 * 1000;

const fixtureText = await readFile(PRODUCTS_FIXTURE, 'utf8');
let dir;

/** Give every test in the enclosing describe its own empty directory. */
function useDir() {
  beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), 'pr-swarm-scope-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
}

const config = () => parseProductsConfig(fixtureText);
const scope = () => scopeFrom(config());

describe('#74 the products file: forks are read too', () => {
  it('reads the forked_repositories list next to the ignored and mapped products', () => {
    const parsed = config();
    assert.deepEqual([...parsed.forked].sort(), ['example-fork', 'example-forked-but-listed']);
    assert.ok(parsed.ignored.has('example-node-tool'));
    assert.ok(parsed.ignored.has('example-dependency'));
    assert.ok(parsed.mapped.has('example-app'));
    assert.ok(!parsed.mapped.has('example-fork'));
  });

  it('gives an empty fork list for a file without the section', () => {
    assert.equal(parseProductsConfig(fixtureText.split('# Metadata about forked repositories')[0]).forked.size, 0);
  });
});

describe('#74 which repositories are PDS EN product repositories', () => {
  const statusOf = (repo) => scopeOf(repo, config()).status;

  it('serves the repositories of a product', () => {
    assert.equal(statusOf(REPO), SCOPE.IN);
    assert.equal(statusOf('example-org/other-app'), SCOPE.IN);
  });

  it('skips a repository of an ignored product (another node, an external dependency)', () => {
    assert.equal(statusOf('example-org/example-node-tool'), SCOPE.IGNORED);
    assert.equal(statusOf('example-org/example-dependency'), SCOPE.IGNORED);
    assert.match(scopeOf('example-org/example-node-tool', config()).reason, /not a PDS EN product/);
  });

  it('skips a forked repository, even when a product also lists it', () => {
    assert.equal(statusOf('example-org/example-fork'), SCOPE.FORKED);
    assert.equal(statusOf('example-org/example-forked-but-listed'), SCOPE.FORKED);
    assert.match(scopeOf('example-org/example-fork', config()).reason, /not a PDS EN product/);
  });

  it('treats a repository in no product as an unknown product', () => {
    const found = scopeOf('example-org/example-unlisted', config());
    assert.equal(found.status, SCOPE.UNKNOWN);
    assert.match(found.reason, /unknown product/);
  });

  it('matches the name whatever the owner, case, or .git suffix', () => {
    assert.equal(repoName('NASA-PDS/Registry-Loader.git'), 'registry-loader');
    assert.equal(statusOf('Example-Org/Example-App.git'), SCOPE.IN);
    assert.equal(statusOf('example-group/example-app'), SCOPE.IN, 'a GitLab path');
    assert.equal(statusOf('some-other-owner/example-node-tool'), SCOPE.IGNORED);
  });

  it('refuses to write to anything but a product repository, with the reason', () => {
    assert.doesNotThrow(() => scope().assertWritable(REPO));
    for (const repo of ['example-org/example-node-tool', 'example-org/example-fork', 'example-org/example-unlisted']) {
      assert.throws(() => scope().assertWritable(repo), ScopeError, repo);
    }
    assert.throws(() => scope().assertWritable('example-org/example-fork'), /never writes there/);
  });
});

describe('#74 loading the products file never falls back to allowing everything', () => {
  useDir();
  const noNetwork = async () => { throw new ScopeError('no network'); };
  const cachePath = () => path.join(dir, 'pds-products.yaml');

  it('uses a local copy named by PR_SWARM_PRODUCTS_FILE, without the network or a cache', async () => {
    const loaded = await loadScopeConfig({ PR_SWARM_PRODUCTS_FILE: PRODUCTS_FIXTURE, PR_SWARM_OWNERS: 'example-org', PR_SWARM_STATE_DIR: dir }, { fetchText: noNetwork });
    assert.ok(loaded.mapped.has('example-app'));
    await assert.rejects(stat(cachePath()), { code: 'ENOENT' });
  });

  it('fails loudly when the named local copy does not exist', async () => {
    await assert.rejects(loadScopeConfig({ PR_SWARM_PRODUCTS_FILE: path.join(dir, 'missing.yaml') }), ScopeError);
  });

  it('fetches the file once, saves it, and reuses it for seven days', async () => {
    let fetches = 0;
    const fetchText = async () => { fetches += 1; return fixtureText; };
    const env = { PR_SWARM_STATE_DIR: dir };
    const now = () => Date.now();
    await loadScopeConfig(env, { fetchText, now });
    await loadScopeConfig(env, { fetchText, now });
    assert.equal(fetches, 1, 'the second load comes from the cache');
    assert.equal(await readFile(cachePath(), 'utf8'), fixtureText);
  });

  it('fetches again once the cached copy is seven days old', async () => {
    let fetches = 0;
    const fetchText = async () => { fetches += 1; return fixtureText; };
    const env = { PR_SWARM_STATE_DIR: dir };
    await loadScopeConfig(env, { fetchText });
    const old = new Date(Date.now() - PRODUCTS_CACHE_TTL_MS - DAY);
    await utimes(cachePath(), old, old);
    await loadScopeConfig(env, { fetchText });
    assert.equal(fetches, 2);
  });

  it('fails when the fetch fails, even if an older cached copy exists: no stale fallback, no allow-all', async () => {
    await writeFile(cachePath(), fixtureText);
    const old = new Date(Date.now() - PRODUCTS_CACHE_TTL_MS - DAY);
    await utimes(cachePath(), old, old);
    await assert.rejects(loadScopeConfig({ PR_SWARM_STATE_DIR: dir }, { fetchText: noNetwork }), /will not write without the products file/);
  });

  it('fails when the file has a layout the parser does not know, instead of allowing everything', async () => {
    const fetchText = async () => 'products:\n  only:\n    repositories:\n      - example-app\n';
    await assert.rejects(loadScopeConfig({ PR_SWARM_STATE_DIR: dir }, { fetchText }), /layout may have changed/);
    await assert.rejects(stat(cachePath()), { code: 'ENOENT' }, 'a file that does not parse is not cached');
  });
});

describe('#74 triage skips repositories that are not PDS EN products', () => {
  const route = (repo, options = {}) => classify(githubRecord('approvedClean', repo), { ...OPTIONS, scope: scope(), ...options });

  it('routes a product repository as usual and says writes are allowed', () => {
    const rec = route(REPO);
    assert.equal(rec.route, 'merge');
    assert.equal(rec.scope, SCOPE.IN);
    assert.equal(rec.writesAllowed, true);
  });

  for (const [repo, status] of [
    ['example-org/example-node-tool', SCOPE.IGNORED], ['example-org/example-fork', SCOPE.FORKED], ['example-org/example-unlisted', SCOPE.UNKNOWN],
  ]) {
    it(`skips ${status} repositories, even an approved PR that would otherwise merge`, () => {
      const rec = route(repo);
      assert.equal(rec.route, 'skip');
      assert.equal(rec.scope, status);
      assert.equal(rec.writesAllowed, false);
      assert.match(rec.reasons.join(' '), /not a PDS EN product|unknown product/);
    });
  }

  it('does not nudge a stale draft in a repository that is not ours', () => {
    const rec = classify(githubRecord('draftIdle', 'example-org/example-node-tool'), { ...OPTIONS, scope: scope() });
    assert.equal(rec.route, 'skip');
    assert.equal(classify(githubRecord('draftIdle'), { ...OPTIONS, scope: scope() }).route, 'nudge-draft', 'the same draft in a product repository is nudged');
  });

  it('classifies them as usual with --include-ignored, but still says writes are not allowed', () => {
    const rec = route('example-org/example-node-tool', { includeIgnored: true });
    assert.equal(rec.route, 'merge');
    assert.equal(rec.scope, SCOPE.IGNORED);
    assert.equal(rec.writesAllowed, false);
  });

  it('never merges a record that says writes are not allowed, whatever its route says', () => {
    const rec = { ...route('example-org/example-node-tool', { includeIgnored: true }), verifierVerdict: 'pass' };
    rec.verifierHead = rec.head;
    assert.throws(() => guardMerge({ command: 'gh', args: ['pr', 'merge', String(rec.number), '--repo', rec.repo, '--squash'] }, rec), MergeGuardError);
  });

  it('adds the products flags to the command line', () => {
    const args = parseArgs(['--me', 'me-user', '--no-gitlab', '--include-ignored', '--products-file', '/tmp/products.yaml'], {});
    assert.equal(args.includeIgnored, true);
    assert.equal(args.productsFile, '/tmp/products.yaml');
    assert.equal(parseArgs(['--me', 'me-user', '--no-gitlab'], {}).includeIgnored, false);
  });
});

describe('#74 a write to a repository that is not ours is refused, in a dry run too', () => {
  useDir();
  const calls = [];
  const runner = async (invocation) => { calls.push(invocation); return 'ok'; };
  const env = (writes) => ({
    PR_SWARM_STATE_DIR: dir, PR_SWARM_PRODUCTS_FILE: PRODUCTS_FIXTURE, PR_SWARM_OWNERS: 'example-org', ...(writes === undefined ? {} : { PR_SWARM_WRITES: writes }),
  });
  const comment = (repo, ...extra) => ['perform', '--class', 'comment', '--provider', 'github', '--repo', repo, '--number', '12',
    '--kind', 'ping-author', '--sha', SHA, ...extra, '--', 'gh', 'pr', 'comment', '12', '--repo', repo, '--body-file', '/tmp/body.md'];
  beforeEach(() => { calls.length = 0; });

  it('still allows a product repository: a dry run, and a real run when the class is enabled', async () => {
    assert.equal((await run(comment(REPO), { env: env(), runner })).code, EXIT.DRY_RUN);
    assert.equal((await run(comment(REPO), { env: env('comment'), runner })).code, EXIT.OK);
    assert.equal(calls.length, 1);
  });

  for (const repo of ['example-org/example-node-tool', 'example-org/example-fork', 'example-org/example-unlisted']) {
    it(`refuses ${repo} with every write class enabled, and never reaches the runner`, async () => {
      for (const writes of [undefined, 'comment', 'comment,review,approval,merge,push,update-branch']) {
        await assert.rejects(run(comment(repo), { env: env(writes), runner }), ScopeError, writes ?? 'dry run');
      }
      assert.equal(calls.length, 0);
    });
  }

  it('refuses when the command and the locator name different repositories and one of them is not ours', async () => {
    const argv = ['perform', '--class', 'comment', '--provider', 'github', '--repo', REPO, '--number', '12', '--kind', 'ping-author', '--sha', SHA,
      '--', 'gh', 'pr', 'comment', '12', '--repo', 'example-org/example-node-tool', '--body-file', '/tmp/body.md'];
    await assert.rejects(run(argv, { env: env('comment'), runner }), ScopeError);
    assert.equal(calls.length, 0);
  });

  it('refuses a write whose repository cannot be told, after the command has passed its own shape checks', async () => {
    // No CLI route gets here (each needs a locator first), so the gate is exercised directly.
    const gate = await scopedGate(createWriteGate({ enabled: ['comment', 'push'], runner }), {}, { command: 'gh', args: ['pr', 'comment', '12'] }, scope());
    await assert.rejects(gate.perform('comment', { command: 'gh', args: ['pr', 'comment', '12', '--body-file', '/tmp/b.md'] }, {}), /Cannot tell which repository/);
    // A command that is bad for its own reason is refused for that reason, not for the missing repository.
    await assert.rejects(gate.perform('push', { command: 'git', args: ['push', '--force'] }, {}), WriteShapeError);
    await assert.rejects(gate.perform('comment', { command: 'gh', args: ['pr', 'comment', '12', '--admin'] }, {}), MergeGuardError);
    assert.equal(calls.length, 0);
    // A write that names its repository goes through the gate as usual.
    const named = await scopedGate(createWriteGate({ enabled: ['comment'], runner }), { repo: REPO }, { command: 'gh', args: ['pr', 'comment', '12'] }, scope());
    assert.equal((await named.perform('comment', { command: 'gh', args: ['pr', 'comment', '12', '--repo', REPO, '--body-file', '/tmp/b.md'] }, {})).executed, true);
  });

  it('refuses a bare comment for its missing ledger key before it is ever scoped', async () => {
    const bare = ['perform', '--class', 'comment', '--', 'gh', 'pr', 'comment', '12', '--body-file', '/tmp/body.md'];
    await assert.rejects(run(bare, { env: env('comment'), runner }), CliUsageError);
    assert.equal(calls.length, 0);
  });

  it('refuses every write when the products file cannot be loaded', async () => {
    const broken = { ...env('comment'), PR_SWARM_PRODUCTS_FILE: path.join(dir, 'missing.yaml') };
    await assert.rejects(run(comment(REPO), { env: broken, runner }), ScopeError);
    assert.equal(calls.length, 0);
  });

  it('refuses guard-merge for a record whose repository is not ours', async () => {
    const record = { ...classify(githubRecord('approvedClean', 'example-org/example-node-tool'), OWN), verifierVerdict: 'pass' };
    record.verifierHead = record.head;
    const file = path.join(dir, 'record.json');
    await writeFile(file, JSON.stringify(record));
    await assert.rejects(run(['guard-merge', '--record-file', file, '--', 'gh', 'pr', 'merge', String(record.number), '--repo', record.repo, '--squash'], { env: env() }), ScopeError);
  });
});
