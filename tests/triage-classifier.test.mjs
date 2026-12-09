import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import {
  classify, parseArgs, excludeBotsGithub, excludeBotsGitlab, isInfraRepo, isReleasePr,
  TriageArgumentError,
} from '../static/marketplace/skills/triaging-open-prs/scripts/triage-prs.mjs';
import {
  GITHUB_CASE_NAMES, GITHUB_SEARCH_LISTING, GITLAB_SEARCH_LISTING, SKILL_DIR, OPTIONS,
  githubRecord, gitlabRecord,
} from './helpers.mjs';

const run = promisify(execFile);
const route = (name, { repo, options = OPTIONS } = {}) => classify(githubRecord(name, repo), options);

describe('#74 bot pull requests are excluded', () => {
  it('drops GitHub bot authors and keeps humans', () => {
    const kept = excludeBotsGithub(GITHUB_SEARCH_LISTING);
    assert.deepEqual(kept.map((p) => p.number), [12]);
  });

  it('drops GitLab bot authors and keeps humans', () => {
    const kept = excludeBotsGitlab(GITLAB_SEARCH_LISTING);
    assert.deepEqual(kept.map((p) => p.iid), [5]);
  });
});

describe('#74 merge gate', () => {
  it('routes an approved, current, green, CLEAN PR to merge', () => {
    const rec = route('approvedClean');
    assert.equal(rec.route, 'merge');
    assert.match(rec.reasons.join(' '), /merge state CLEAN/);
  });

  for (const state of ['approvedBlocked', 'approvedUnknown', 'approvedUnstable']) {
    it(`never routes ${state} to merge (merge state is not CLEAN)`, () => {
      const rec = route(state);
      assert.notEqual(rec.route, 'merge');
      assert.equal(rec.route, 'skip');
      assert.match(rec.reasons.join(' '), /not CLEAN/);
    });
  }

  it('does not merge while checks are still running', () => {
    assert.equal(route('approvedChecksPending').route, 'skip');
  });

  it('sends an approval that predates a later code commit back to review', () => {
    const rec = route('staleApproval');
    assert.equal(rec.route, 'review');
    assert.match(rec.reasons.join(' '), /approval predates latest commit/);
  });

  it('keeps an approval when only a base-branch merge commit followed it', () => {
    assert.equal(route('baseMergeAfterApproval').route, 'merge');
  });

  it('escalates an approved, clean PR in an infrastructure repository instead of merging', () => {
    const rec = route('approvedClean', { repo: 'example-org/example-infra' });
    assert.equal(rec.route, 'escalate-human');
  });

  it('never merges a GitLab merge request, even when approved and mergeable', () => {
    const rec = classify(gitlabRecord(), OPTIONS);
    assert.equal(rec.provider, 'gitlab');
    assert.notEqual(rec.route, 'merge');
    assert.equal(rec.route, 'escalate-human');
  });

  it('holds for every fixture: a merge route implies every gate condition', () => {
    const candidates = [
      ...GITHUB_CASE_NAMES.flatMap((name) => [
        route(name),
        route(name, { repo: 'example-org/example-infra' }),
        route(name, { options: { ...OPTIONS, me: 'alice-dev' } }),
      ]),
      classify(gitlabRecord(), OPTIONS),
    ];
    for (const rec of candidates.filter((r) => r.route === 'merge')) {
      assert.equal(rec.provider, 'github');
      assert.equal(rec.reviewDecision, 'APPROVED');
      assert.equal(rec.mergeState, 'CLEAN');
      assert.equal(rec.staleApproval, false);
      assert.deepEqual(rec.failingChecks, []);
      assert.equal(rec.pendingChecks, 0);
      assert.equal(isReleasePr(rec), false);
      assert.equal(isInfraRepo(rec.repo), false);
    }
    assert.ok(candidates.some((r) => r.route === 'merge'), 'at least one fixture must route to merge');
  });
});

describe('#74 release PRs', () => {
  it('escalates a release PR named by title', () => {
    assert.equal(route('releaseByTitle').route, 'escalate-human');
  });

  it('escalates a release PR named by branch', () => {
    assert.equal(route('releaseByBranch').route, 'escalate-human');
  });

  it('does not escalate a PR that only mentions "release" inside its title', () => {
    assert.equal(route('titleMentionsReleaseFix').route, 'merge');
  });
});

describe('#74 failing checks, conflicts, requested changes, behind base', () => {
  it('pings the author of someone else\'s PR on failing checks', () => {
    const rec = route('failingChecks');
    assert.equal(rec.route, 'ping-author');
    assert.match(rec.reasons.join(' '), /failing checks: build/);
  });

  it('sends the user\'s own PR with failing checks to update', () => {
    const rec = route('failingChecks', { options: { ...OPTIONS, me: 'alice-dev' } });
    assert.equal(rec.mine, true);
    assert.equal(rec.route, 'update');
  });

  it('pings the author on a conflict in someone else\'s PR, and updates the user\'s own', () => {
    assert.equal(route('conflict').route, 'ping-author');
    assert.equal(route('conflict', { options: { ...OPTIONS, me: 'alice-dev' } }).route, 'update');
  });

  it('routes requested changes to update and names the reviewer', () => {
    const rec = route('changesRequested');
    assert.equal(rec.route, 'update');
    assert.match(rec.reasons.join(' '), /carol-reviewer/);
  });

  it('routes a branch behind its base to update-branch', () => {
    assert.equal(route('behindBase').route, 'update-branch');
  });
});

describe('#74 drafts, staleness, and own PRs', () => {
  it('nudges a draft idle past the threshold and reports its idle days', () => {
    const rec = route('draftIdle');
    assert.equal(rec.route, 'nudge-draft');
    assert.equal(rec.stale, true);
    assert.equal(rec.idleDays, 36); // 2026-11-01 09:00 to 2026-12-08 00:00, rounded down
  });

  it('skips a fresh draft', () => {
    const rec = route('draftFresh');
    assert.equal(rec.route, 'skip');
    assert.equal(rec.stale, false);
  });

  it('applies the same threshold to non-drafts without changing their route', () => {
    const rec = route('unreviewed', { options: { ...OPTIONS, staleDays: 1 } });
    assert.equal(rec.stale, true);
    assert.equal(rec.route, 'review');
  });

  it('notes that another reviewer must approve the user\'s own unreviewed PR', () => {
    const own = route('unreviewed', { options: { ...OPTIONS, me: 'alice-dev' } });
    assert.equal(own.route, 'review');
    assert.match(own.reasons.join(' '), /another reviewer must approve/);
    const other = route('unreviewed');
    assert.doesNotMatch(other.reasons.join(' '), /another reviewer must approve/);
  });
});

describe('#74 arguments and entry point', () => {
  it('requires --me', () => {
    assert.throws(() => parseArgs(['--no-gitlab'], {}), TriageArgumentError);
  });

  it('requires a GitLab host unless --no-gitlab is given', () => {
    assert.throws(() => parseArgs(['--me', 'a'], {}), /GitLab host not set/);
    assert.equal(parseArgs(['--me', 'a', '--no-gitlab'], {}).gitlab, false);
  });

  it('takes the GitLab host from PR_SWARM_GITLAB_HOST', () => {
    const args = parseArgs(['--me', 'a'], { PR_SWARM_GITLAB_HOST: 'gitlab.example.com' });
    assert.equal(args.gitlabHost, 'gitlab.example.com');
  });

  it('rejects an unknown flag and a non-positive stale threshold', () => {
    assert.throws(() => parseArgs(['--me', 'a', '--bogus'], {}), /Unknown argument/);
    assert.throws(() => parseArgs(['--me', 'a', '--no-gitlab', '--stale-days', '0'], {}), /--stale-days/);
  });

  it('treats an inherited object name such as toString as an unknown flag', () => {
    assert.throws(() => parseArgs(['--me', 'a', 'toString'], {}), /Unknown argument: toString/);
    assert.throws(() => parseArgs(['--me', 'a', 'constructor'], {}), /Unknown argument: constructor/);
  });

  it('parses every value flag and rejects a missing GitLab host', () => {
    const args = parseArgs(['--me', 'a', '--me-gitlab', 'b', '--owner', 'o', '--repo', 'o/r1', '--repo', 'o/r2',
      '--out', 'x.json', '--stale-days', '30', '--gitlab-host', 'gitlab.example.com', '--gitlab-group', 'g',
      '--report-file', 'r.json', '--report-window-days', '3'], {});
    assert.equal(args.me, 'a');
    assert.equal(args.meGitlab, 'b');
    assert.equal(args.owner, 'o');
    assert.deepEqual(args.repos, ['o/r1', 'o/r2']);
    assert.equal(args.out, 'x.json');
    assert.equal(args.staleDays, 30);
    assert.equal(args.gitlabHost, 'gitlab.example.com');
    assert.equal(args.gitlabGroup, 'g');
    assert.equal(args.reportFile, 'r.json');
    assert.equal(args.reportWindowDays, 3);
    assert.throws(() => parseArgs(['--me', 'a'], {}), /GitLab host not set/);
  });

  it('still runs as a command: exits 2 with a message when --me is missing', async () => {
    const script = path.join(SKILL_DIR, 'scripts', 'triage-prs.mjs');
    await assert.rejects(run(process.execPath, [script]), (err) => {
      assert.equal(err.code, 2);
      assert.match(err.stderr, /--me/);
      return true;
    });
  });
});
