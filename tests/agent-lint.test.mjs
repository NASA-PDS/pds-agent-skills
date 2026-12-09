import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { AGENTS_DIR, MARKETPLACE, ROOT, SKILL_DIR, readJson } from './helpers.mjs';

const registry = readJson(ROOT, 'static', 'data', 'registry.json');
const SKILLS_DIR = path.join(MARKETPLACE, 'skills');
const KNOWN_TOOLS = new Set([
  'Agent', 'Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'Skill', 'WebFetch', 'WebSearch', 'NotebookEdit',
]);
// Skills that ship with Claude Code, not with this marketplace.
const BUILT_IN_SKILLS = new Set(['code-review', 'simplify', 'security-review']);

const agentNames = readdirSync(AGENTS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
const skillNames = new Set(readdirSync(SKILLS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name));
const bundleNames = new Set((registry.bundles ?? []).map((b) => b.name));
const scriptNames = new Set(readdirSync(path.join(SKILL_DIR, 'scripts')));

const read = (...p) => readFileSync(path.join(...p), 'utf8');
const agentText = (name) => read(AGENTS_DIR, name, 'AGENT.md');

/** Parse the YAML frontmatter block (flat key: value pairs). */
function frontmatter(text) {
  const m = text.match(/^---\n([\s\S]*?)\n---\n/);
  if (!m) return null;
  const out = {};
  for (const line of m[1].split('\n')) {
    const kv = line.match(/^([A-Za-z][\w-]*):\s*(.*)$/);
    if (kv) out[kv[1]] = kv[2].trim();
  }
  return out;
}

/** Parse standards.md table rows into { id, severity }. */
function standardsItems() {
  const items = [];
  for (const line of read(SKILL_DIR, 'standards.md').split('\n')) {
    const cells = line.split('|').map((c) => c.trim());
    if (cells.length >= 5 && /^[A-Z]\d+$/.test(cells[1])) {
      items.push({ id: cells[1], severity: cells[cells.length - 2] });
    }
  }
  return items;
}

describe('#78 every recorded write names its kind and commit', () => {
  // A review or approval that is not passed --kind and --sha is not recorded in the ledger, so a rerun on the same
  // head would submit it again.
  for (const [name, writeClass] of [['pr-review', 'review'], ['pr-review', 'approval'], ['pr-triage', 'comment']]) {
    it(`${name}: every \`perform --class ${writeClass}\` example carries --kind and --sha`, () => {
      const text = agentText(name);
      const examples = [...text.matchAll(new RegExp(`perform --class ${writeClass}\\b[^\\n]*`, 'g'))].map((m) => m[0]);
      for (const example of examples) {
        assert.match(example, /perform --class \w+ --kind [\w-]+ --sha /, `missing --kind and --sha: ${example.slice(0, 90)}`);
      }
      assert.ok(examples.length > 0 || writeClass !== 'review', `${name} has a ${writeClass} example`);
    });
  }

  it('pr-review submits a request-changes review as one write, not one command per comment', () => {
    const text = agentText('pr-review');
    assert.match(text, /submit every finding as one review/);
    assert.doesNotMatch(text, /gh pr review "\$PR_NUMBER" --repo "\$REPO" --request-changes/);
  });

  it('pr-triage passes --activity-at with a stale nudge', () => {
    const nudge = agentText('pr-triage').split('\n').find((l) => l.includes('--kind stale-nudge'));
    assert.ok(nudge, 'pr-triage has a stale-nudge example');
    assert.match(nudge, /--activity-at/);
  });
});

describe('#75 agent definitions', () => {
  it('has the five swarm agents and each is registered', () => {
    assert.deepEqual([...agentNames].sort(), ['pr-review', 'pr-team-manager', 'pr-triage', 'pr-update', 'pr-verifier']);
    assert.deepEqual(registry.agents.map((a) => a.name).sort(), [...agentNames].sort());
  });

  for (const name of agentNames) {
    describe(`#75 ${name}`, () => {
      const text = agentText(name);
      const fm = frontmatter(text);

      it('has frontmatter with a name matching its directory and a real description', () => {
        assert.ok(fm, 'frontmatter block is present');
        assert.equal(fm.name, name);
        assert.ok(fm.description && fm.description.length >= 40, 'description is meaningful');
      });

      it('lists only known tools', (t) => {
        if (fm.tools === undefined) {
          t.skip('the agent does not declare a tools list');
          return;
        }
        const tools = fm.tools.split(',').map((t) => t.trim()).filter(Boolean);
        assert.ok(tools.length > 0, 'tools is not empty when present');
        for (const t of tools) assert.ok(KNOWN_TOOLS.has(t), `unknown tool ${t}`);
      });

      it('references only agents, bundles, skills, and files that exist', () => {
        for (const ref of new Set(text.match(/\bpr-[a-z]+(?:-[a-z]+)*\b/g) ?? [])) {
          // `pr-swarm-<something>` names a directory the swarm creates, not an agent.
          if (ref.startsWith('pr-swarm-')) continue;
          assert.ok(agentNames.includes(ref) || bundleNames.has(ref), `unknown agent or bundle ${ref}`);
        }
        for (const [, skill] of text.matchAll(/`([a-z][a-z0-9-]*)` skill\b/g)) {
          assert.ok(skillNames.has(skill) || BUILT_IN_SKILLS.has(skill), `unknown skill ${skill}`);
        }
        for (const [, script] of text.matchAll(/scripts\/([A-Za-z0-9._-]+\.mjs)/g)) {
          assert.ok(scriptNames.has(script), `missing script ${script}`);
        }
        if (/standards\.md/.test(text)) assert.ok(existsSync(path.join(SKILL_DIR, 'standards.md')));
      });

      it('never presents --admin or an attribution trailer as allowed', () => {
        for (const line of text.split('\n')) {
          if (/--admin|Co-Authored-By/i.test(line)) assert.match(line, /\b(never|not|no|without)\b/i, line);
        }
      });
    });
  }

  it('declares a registry dependency that exists for every agent', () => {
    const known = new Set([...registry.skills, ...registry.agents].map((e) => e.name));
    for (const agent of registry.agents) {
      for (const dep of agent.dependencies ?? []) assert.ok(known.has(dep), `${agent.name} depends on missing ${dep}`);
    }
  });
});

describe('#75 the triaging-open-prs skill', () => {
  const skillText = read(SKILL_DIR, 'SKILL.md');

  it('has frontmatter naming itself', () => {
    const fm = frontmatter(skillText);
    assert.equal(fm.name, 'triaging-open-prs');
    assert.ok(fm.description.length >= 40);
  });

  it('references only scripts that exist', () => {
    for (const [, script] of skillText.matchAll(/scripts\/([A-Za-z0-9._-]+\.mjs)/g)) {
      assert.ok(scriptNames.has(script), `missing script ${script}`);
    }
  });

  it('documents every route the classifier can return', () => {
    for (const route of ['merge', 'update-branch', 'update', 'review', 'ping-author', 'nudge-draft', 'escalate-human', 'skip', 'error']) {
      assert.ok(skillText.includes(`\`${route}\``), `route ${route} is documented`);
    }
  });

  it('allows --admin only in a sentence that forbids it', () => {
    for (const line of skillText.split('\n')) {
      if (/--admin/.test(line)) assert.match(line, /\b(never|not|no)\b/i, line);
    }
  });

  it('states the 2 round trip limit that the orchestrator and the reviewer enforce', () => {
    for (const text of [skillText, agentText('pr-triage'), agentText('pr-review')]) {
      assert.match(text, /\b2\b[^.\n]{0,60}round trips?|round trips?[^.\n]{0,60}\b2\b/i);
    }
  });

  it('has the updater record each round trip in the ledger', () => {
    assert.match(agentText('pr-update'), /roundTrips/);
  });
});

describe('#75 standards.md', () => {
  const items = standardsItems();

  it('gives every item an ID and a severity, with no duplicate IDs', () => {
    assert.ok(items.length >= 40, `found ${items.length} items`);
    assert.equal(new Set(items.map((i) => i.id)).size, items.length, 'duplicate item ID');
    for (const i of items) assert.match(i.severity, /^(BLOCK|WARN|FIX)\b/, `${i.id} severity is "${i.severity}"`);
  });

  it('reports the same version in its header and in the verdict example', () => {
    const text = read(SKILL_DIR, 'standards.md');
    const version = text.match(/^Version:\s*(\S+)/m)[1];
    assert.match(text, new RegExp(`"standardsVersion": "${version.replaceAll('.', '\\.')}"`));
  });
});

describe('#75 verifier block and warn rules match standards.md', () => {
  const byId = new Map(standardsItems().map((i) => [i.id, i.severity]));
  const verifier = agentText('pr-verifier');

  it('cites only standard IDs that exist, including every ID inside "X1 to X6" ranges', () => {
    for (const [, letter, from, to] of verifier.matchAll(/\b([A-Z])(\d+) to \1(\d+)\b/g)) {
      for (let n = Number(from); n <= Number(to); n += 1) assert.ok(byId.has(`${letter}${n}`), `${letter}${n}`);
    }
    for (const id of new Set(verifier.match(/\b[A-Z]\d\b/g) ?? [])) {
      if (/^[ETICDSQXB]\d$/.test(id)) assert.ok(byId.has(id), `verifier cites missing ${id}`);
    }
  });

  it('blocks missing evidence for code and infrastructure, and only warns for documentation and configuration', () => {
    assert.match(byId.get('E1'), /^BLOCK/);
    assert.match(byId.get('E5'), /^WARN/);
    assert.match(byId.get('E6'), /^BLOCK/);
    assert.match(verifier, /blocks code and infrastructure/);
    assert.match(verifier, /only warns for documentation and configuration/);
  });

  it('treats CI alone as insufficient evidence in both the agent and the standard', () => {
    assert.match(verifier, /Green CI alone does not satisfy E1/);
    assert.match(read(SKILL_DIR, 'standards.md'), /Passing CI alone is not evidence/);
  });

  it('keeps the severity words the agents use in the verdict format', () => {
    const text = read(SKILL_DIR, 'standards.md');
    for (const verdict of ['pass', 'fix', 'block']) assert.ok(text.includes(`\`${verdict}\``), verdict);
  });
});
