import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { parseArgv } from '../static/marketplace/skills/triaging-open-prs/scripts/ledger-cli.mjs';
import { COMMENT_KINDS } from '../static/marketplace/skills/triaging-open-prs/scripts/ledger.mjs';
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
    for (const route of ['merge', 'update-branch', 'update', 'request-changes', 'review', 'ping-author', 'nudge-draft', 'hold',
      'escalate-human', 'skip', 'error']) {
      assert.ok(skillText.includes(`\`${route}\``), `route ${route} is documented`);
    }
  });

  it('documents every flag of triage-prs.mjs and every comment kind the ledger accepts', () => {
    for (const flag of ['--me', '--me-gitlab', '--stale-days', '--no-gitlab', '--out', '--owner', '--repo', '--gitlab-host',
      '--gitlab-group', '--report-file', '--report-window-days', '--keep-open-file']) {
      assert.ok(skillText.includes(`\`${flag}`), `flag ${flag} is documented`);
    }
    for (const kind of COMMENT_KINDS) assert.ok(skillText.includes(`\`${kind}\``), `comment kind ${kind} is documented`);
  });

  it('names only ledger-cli commands that exist, in the skill and in every agent', () => {
    for (const text of [skillText, ...agentNames.map(agentText)]) {
      for (const [, command] of text.matchAll(/ledger-cli\.mjs (?:`)?([a-z][a-z-]+)/g)) {
        assert.doesNotThrow(() => parseArgv([command]), `ledger-cli has no command "${command}"`);
      }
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
      if (/^[ETICDSQXBR]\d$/.test(id)) assert.ok(byId.has(id), `verifier cites missing ${id}`);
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
    for (const verdict of ['pass', 'fix', 'block', 'hold']) assert.ok(text.includes(`\`${verdict}\``), verdict);
  });
});

describe('#75 review conversations, approvals, and holds are written into the standards and the agents', () => {
  const byId = new Map(standardsItems().map((i) => [i.id, i.severity]));
  const standards = read(SKILL_DIR, 'standards.md');

  it('requires every Copilot or developer conversation to be resolved, and says it belongs in the handbook', () => {
    assert.match(byId.get('R1'), /^BLOCK/);
    assert.match(byId.get('R2'), /^WARN/);
    assert.match(byId.get('R3'), /^BLOCK/);
    assert.match(standards, /by an update that addresses it, or by a rationale posted on the thread, followed by resolving the thread/);
    assert.match(standards, /belongs in the handbook's git-and-pr guidance/);
  });

  it('blocks a PR on an icebox issue and an outside contributor\'s PR without tests', () => {
    assert.match(byId.get('I7'), /^BLOCK/);
    assert.match(byId.get('E7'), /^BLOCK/);
  });

  it('does not count Copilot\'s Co-authored-by trailer as a C6 violation, in the standard and in the verifier', () => {
    assert.match(standards, /Copilot's coding agent adds to its own commits is accurate authorship and is not a violation/);
    assert.match(agentText('pr-verifier'), /Copilot's coding agent is not a C6 violation/);
  });

  it('describes the verdict record with the head commit, warnings, passed checks, one ID per finding, and hold', () => {
    for (const field of ['"headSha"', '"warnings"', '"passed"', '"waitingFor"']) assert.ok(standards.includes(field), field);
    assert.match(standards, /exactly one standard ID/);
    assert.match(standards, /A `block` verdict always wins over a reviewer's `minor-fixes`/);
  });

  it('lets the verifier read SonarCloud\'s public API with curl, read-only, and no agent uses WebFetch', () => {
    const verifier = agentText('pr-verifier');
    assert.match(frontmatter(verifier).tools, /\bBash\b/);
    assert.match(verifier, /GET requests only, send no credentials/);
    for (const name of agentNames) {
      assert.doesNotMatch(frontmatter(agentText(name)).tools ?? '', /WebFetch/, `${name} does not use WebFetch: SonarCloud answers it with HTTP 403`);
    }
  });

  it('makes the reviewer approve only when certain, and otherwise say it waits for a human', () => {
    const review = agentText('pr-review');
    assert.match(review, /when you are certain/);
    assert.match(review, /no unresolved conversation, every check is green, and no linked issue is `icebox`/);
    assert.match(review, /perform --class comment --kind approval-pending --sha "\$HEAD_SHA"/);
    assert.match(review, /would approve but will wait for a human approval to be sure/);
    assert.match(review, /still BLOCKED after your approval, report what is missing and stop/);
    assert.match(review, /Never approve a PR that has an unresolved review conversation/);
  });

  it('routes an approved but BLOCKED PR with a requested review to the reviewer', () => {
    const skill = read(SKILL_DIR, 'SKILL.md');
    assert.match(skill, /approved but BLOCKED on a required review that is still requested/);
    assert.match(agentText('pr-triage'), /approved PR that is BLOCKED on a required review/);
  });

  it('has the updater resolve every thread, leave the stuck ones open, and never write an outside contributor\'s tests', () => {
    const update = agentText('pr-update');
    assert.match(update, /Attempt to resolve every thread, including those from human developers/);
    assert.match(update, /leave that thread open and report it as a numbered question/);
    assert.match(update, /Never write tests for an outside contributor's PR/);
    assert.doesNotMatch(update, /Do not resolve a thread the reviewer must close/);
  });

  it('moves the review cursor only after a review was actually posted, never after a dry run', () => {
    const review = agentText('pr-review');
    assert.match(review, /been posted \(`perform` exit code 0\), or was already posted for this head \(exit code 10\)/);
    assert.match(review, /Never run it after a dry run \(exit code 12\)/);
    assert.doesNotMatch(review, /proposed in a dry run and signed off/);
    assert.match(read(SKILL_DIR, 'SKILL.md'), /Never run it after a dry run, because a proposed review has not happened/);
  });

  it('records each thread reply under the id of the last comment, and leaves the idempotent resolve unkeyed', () => {
    const update = agentText('pr-update');
    assert.match(update, /perform --class review --kind thread-reply --sha "\$COMMENT_ID" --provider github --repo "\$REPO" --number "\$PR_NUMBER"/);
    assert.match(update, /Resolving needs no ledger key, because resolving a thread that is already resolved changes nothing/);
    assert.match(read(SKILL_DIR, 'SKILL.md'), /a review, and an approval each need `--kind` and `--sha`/);
  });

  it('gives the updater\'s branch update and thread resolve the PR locator the CLI now requires', () => {
    const update = agentText('pr-update');
    assert.match(update, /perform --class update-branch --provider github --repo "\$REPO" --number "\$PR_NUMBER" -- gh pr update-branch/);
    assert.match(update, /perform --class review --provider github --repo "\$REPO" --number "\$PR_NUMBER" -- gh api graphql/);
    assert.match(update, /refuses a thread of any other PR/);
    const skill = read(SKILL_DIR, 'SKILL.md');
    assert.match(skill, /`update-branch` requires the PR locator as well/);
    assert.match(skill, /A repository may carry a host prefix only for the locator's own provider/);
  });

  it('documents the verdict PR binding, the strict resolve call, the explicit POST, the push remote, and the question lock', () => {
    const skill = read(SKILL_DIR, 'SKILL.md');
    for (const phrase of [
      'the guard refuses a verdict whose `pr` is not the PR being merged',
      'exactly those two `-f` fields and nothing else',
      'accepts only an explicit `--method POST`',
      'must be the PR\'s own repository on the right host',
      'Adding and answering run under a lock and read the file again inside it',
      'or one the description names with a keyword such as `refs #7`',
      'A lookup that fails for any reason other than "not found" makes the PR an `error`',
    ]) {
      assert.ok(skill.includes(phrase), phrase);
    }
    assert.match(read(SKILL_DIR, 'standards.md'), /"pr": "owner\/repo#number"/);
    assert.match(agentText('pr-triage'), /--verdict-file "\$VERDICT_FILE"/);
  });

  it('gives every push and merge example the record file and the PR locator', () => {
    for (const [name, pattern] of [['pr-update', /perform --class push[^\n]*/], ['pr-triage', /perform --class merge[^\n]*/], ['pr-review', /perform --class merge[^\n]*/]]) {
      const example = agentText(name).match(pattern)?.[0];
      assert.ok(example, `${name} has a ${pattern.source.slice(0, 22)} example`);
      assert.match(example, /--record-file "\$OUT_FILE" --provider github --repo "\$REPO" --number "\$PR_NUMBER"/, `${name}: ${example.slice(0, 80)}`);
    }
  });

  it('has the orchestrator hold icebox PRs, ask for Request changes on open conversations, and end with the manager\'s summary', () => {
    const triage = agentText('pr-triage');
    assert.match(triage, /`request-changes`: the PR has unresolved review conversations/);
    assert.match(triage, /perform --class comment --kind icebox-notice --sha "\$HEAD_SHA"/);
    assert.match(triage, /--kind hold-notice/);
    assert.match(triage, /dispatch `pr-team-manager` to write the run summary/);
  });

  it('has the manager reconcile a verifier block over minor fixes and write the summary with stable question numbers', () => {
    const manager = agentText('pr-team-manager');
    assert.match(manager, /a verifier `block` always wins over the reviewer's `minor-fixes`/);
    assert.match(manager, /ledger-cli\.mjs question-add --key/);
    assert.match(manager, /ledger-cli\.mjs question-answer --number/);
    assert.match(manager, /ledger-cli\.mjs summary-write --input/);
    assert.match(manager, /lists every question still waiting for the user, not only the new ones/);
    assert.match(frontmatter(manager).tools, /\bWrite\b/, 'the manager writes the summary input file');
  });

  it('documents the held PRs, the outside-contributor rule, the keep-open list, and the run summary in the skill', () => {
    const skill = read(SKILL_DIR, 'SKILL.md');
    for (const phrase of ['## Held PRs', '## Outside contributors', '## Review conversations', '## Run summary and open questions',
      'icebox-notice', 'hold-notice', 'approval-pending', 'plus 30 more days', 'open-questions.json', 'summary-<UTC timestamp>.md']) {
      assert.ok(skill.includes(phrase), phrase);
    }
  });
});
