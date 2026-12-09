import { describe, it, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm, copyFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ROOT, readJson, MARKETPLACE } from './helpers.mjs';

const require = createRequire(import.meta.url);
const { generateMarketplace } = require('../src/conf/generate-marketplace.js');

const REGISTRY = path.join(ROOT, 'static', 'data', 'registry.json');
const COMMITTED_MARKETPLACE = path.join(ROOT, '.claude-plugin', 'marketplace.json');
const SWARM_SKILLS = ['triaging-open-prs', 'terraform-conventions'];
const SWARM_AGENTS = ['pr-triage', 'pr-review', 'pr-verifier', 'pr-update', 'pr-team-manager'];

let dir;
let tmpRegistry;
let tmpMarketplace;

function generate() {
  const log = mock.method(console, 'log', () => {});
  try {
    generateMarketplace({ registryPath: tmpRegistry, marketplacePath: tmpMarketplace });
  } finally {
    log.mock.restore();
  }
}

describe('#76 the pr-swarm bundle', () => {
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'pr-swarm-bundle-'));
    tmpRegistry = path.join(dir, 'registry.json');
    tmpMarketplace = path.join(dir, 'marketplace.json');
    await copyFile(REGISTRY, tmpRegistry);
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it('lists 2 skills and 5 agents, each agent as a .md path', () => {
    generate();
    const swarm = readJson(tmpMarketplace).plugins.find((p) => p.name === 'pr-swarm');
    assert.ok(swarm, 'pr-swarm plugin is present');
    assert.deepEqual(swarm.skills, SWARM_SKILLS.map((s) => `./skills/${s}`));
    assert.deepEqual(swarm.agents, SWARM_AGENTS.map((a) => `./agents/${a}/AGENT.md`));
    assert.ok(swarm.agents.every((a) => a.endsWith('.md')));
  });

  it('points every listed skill and agent at a file that exists', () => {
    generate();
    const swarm = readJson(tmpMarketplace).plugins.find((p) => p.name === 'pr-swarm');
    for (const s of swarm.skills) assert.ok(existsSync(path.join(MARKETPLACE, s, 'SKILL.md')), s);
    for (const a of swarm.agents) assert.ok(existsSync(path.join(MARKETPLACE, a)), a);
  });

  it('does not also list a bundled entry as a standalone plugin', () => {
    generate();
    const registry = readJson(tmpRegistry);
    const bundled = [...registry.skills, ...registry.agents].filter((e) => e.bundled_in).map((e) => e.name);
    assert.ok(bundled.length >= 6, 'the swarm skill and its five agents are bundled');
    const names = readJson(tmpMarketplace).plugins.map((p) => p.name);
    for (const name of bundled) assert.ok(!names.includes(name), `${name} is also a standalone plugin`);
    assert.equal(new Set(names).size, names.length, 'plugin names are unique');
  });

  it('keeps a shared bundle member that is not marked bundled_in installable on its own', () => {
    generate();
    const registry = readJson(tmpRegistry);
    const swarm = registry.bundles.find((b) => b.name === 'pr-swarm');
    const entries = [...registry.skills, ...registry.agents];
    const shared = [...swarm.skills, ...swarm.agents].filter((n) => !entries.find((e) => e.name === n).bundled_in);
    // terraform-conventions is also used outside the swarm, so removing its own plugin would break those installs.
    assert.deepEqual(shared, ['terraform-conventions']);
    const names = readJson(tmpMarketplace).plugins.map((p) => p.name);
    for (const name of shared) assert.ok(names.includes(name), `${name} is no longer installable on its own`);
  });

  it('only bundles entries into a bundle that exists, and every bundle member is registered', () => {
    const registry = readJson(REGISTRY);
    const bundleNames = registry.bundles.map((b) => b.name);
    for (const e of [...registry.skills, ...registry.agents].filter((x) => x.bundled_in)) {
      assert.ok(bundleNames.includes(e.bundled_in), `${e.name} names missing bundle ${e.bundled_in}`);
    }
    const swarm = registry.bundles.find((b) => b.name === 'pr-swarm');
    const registered = new Set([...registry.skills, ...registry.agents].map((e) => e.name));
    for (const member of [...swarm.skills, ...swarm.agents]) assert.ok(registered.has(member), member);
  });

  it('gives identical output when run twice', async () => {
    generate();
    const firstManifest = await readFile(tmpMarketplace, 'utf8');
    const firstRegistry = await readFile(tmpRegistry, 'utf8');
    generate();
    assert.equal(await readFile(tmpMarketplace, 'utf8'), firstManifest);
    assert.equal(await readFile(tmpRegistry, 'utf8'), firstRegistry);
  });

  it('matches the committed marketplace.json and registry.json', async () => {
    generate();
    assert.deepEqual(readJson(tmpMarketplace), readJson(COMMITTED_MARKETPLACE));
    assert.deepEqual(readJson(tmpRegistry), readJson(REGISTRY));
  });
});
