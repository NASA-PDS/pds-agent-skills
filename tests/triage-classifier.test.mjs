import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import path from 'node:path';
import {
  classify, parseArgs, excludeBotsGithub, excludeBotsGitlab, isInfraRepo, isReleasePr, countUnresolvedThreads,
  assertSearchComplete, SearchLimitError, TriageArgumentError, loadKeepOpen, unresolvedThreadAuthors,
  KEEP_OPEN_EXTRA_DAYS, CliCommandError, fetchIceboxIssues, fetchIssueLabels, isMissingResourceError, linkedIssueRefs,
} from '../static/marketplace/skills/triaging-open-prs/scripts/triage-prs.mjs';
import {
  GITHUB_CASE_NAMES, GITHUB_SEARCH_LISTING, GITLAB_SEARCH_LISTING, SKILL_DIR, OPTIONS,
  githubRecord, githubRecordPatched, gitlabRecord,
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

  it('keeps an approval when only a verified base-branch merge commit followed it', () => {
    const verified = new Set(['bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb']);
    assert.equal(classify(githubRecord('baseMergeAfterApproval', undefined, verified), OPTIONS).route, 'merge');
  });

  it('does not trust a merge-looking commit subject: an unverified merge commit voids the approval', () => {
    const rec = route('baseMergeAfterApproval');
    assert.equal(rec.route, 'review');
    assert.match(rec.reasons.join(' '), /approval predates latest commit/);
  });

  it('never routes an approved PR to merge when no usable approval time proves the approval current', () => {
    const approvedBy = (submittedAt) => [{ author: { login: 'bob-reviewer' }, state: 'APPROVED', submittedAt }];
    const cases = {
      'no reviews at all': [],
      'an approval without a time': approvedBy(undefined),
      'a null approval time': approvedBy(null),
      'an unreadable approval time': approvedBy('not a date'),
    };
    for (const [label, latestReviews] of Object.entries(cases)) {
      const rec = classify(githubRecordPatched('approvedClean', { latestReviews }), OPTIONS);
      assert.equal(rec.approvalFreshnessKnown, false, label);
      assert.notEqual(rec.route, 'merge', label);
      assert.equal(rec.route, 'escalate-human', label);
      assert.match(rec.reasons.join(' '), /unverifiable/, label);
    }
    // A readable approval time still lets the PR merge.
    assert.equal(route('approvedClean').approvalFreshnessKnown, true);
  });

  it('does not need an approval time for a PR that is not approved', () => {
    const rec = classify(githubRecordPatched('approvedClean', { reviewDecision: 'REVIEW_REQUIRED', latestReviews: [] }), OPTIONS);
    assert.equal(rec.approvalFreshnessKnown, true);
    assert.equal(rec.route, 'review');
  });

  it('treats a commit status as green only when its state is SUCCESS', () => {
    assert.equal(route('successStatusContext').route, 'merge');
    const rec = route('unknownStatusState');
    assert.notEqual(rec.route, 'merge');
    assert.deepEqual(rec.failingChecks, ['legacy-ci']);
  });

  for (const name of ['skippedCheck', 'neutralCheck']) {
    it(`treats ${name} as green, the way GitHub does: a skipped or neutral check does not block a merge`, () => {
      assert.equal(route(name).route, 'merge');
    });
  }

  for (const [name, expectedRoute] of [
    ['expectedStatusContext', 'skip'],
    ['cancelledCheck', 'ping-author'],
    ['staleCheck', 'ping-author'],
    ['unknownConclusionCheck', 'ping-author'],
    ['missingConclusionCheck', 'ping-author'],
  ]) {
    it(`never routes ${name} to merge: an expected, cancelled, or stale check is not green`, () => {
      const rec = route(name);
      assert.notEqual(rec.route, 'merge');
      assert.equal(rec.route, expectedRoute);
      assert.ok(rec.pendingChecks > 0 || rec.failingChecks.length > 0);
    });
  }

  it('escalates an approved, clean PR in an infrastructure repository instead of merging', () => {
    const rec = route('approvedClean', { repo: 'example-org/example-infra' });
    assert.equal(rec.route, 'escalate-human');
  });

  it('recognizes every spelling of an infrastructure repository, with or without an owner', () => {
    for (const repo of ['example-infra', 'example-org/pds-infrastructure', 'tenant-infra-deploy', 'infra', 'my-terraform-modules']) {
      assert.equal(isInfraRepo(repo), true, repo);
      assert.equal(route('approvedClean', { repo: `example-org/${repo.split('/').pop()}` }).route, 'escalate-human', repo);
    }
    for (const repo of ['example-app', 'registry', 'pds4-information-model']) assert.equal(isInfraRepo(repo), false, repo);
  });

  it('fails loudly when a search hit its cap instead of dropping the rest of the queue', () => {
    assert.doesNotThrow(() => assertSearchComplete(new Array(999).fill({}), 1000));
    assert.throws(() => assertSearchComplete(new Array(1000).fill({}), 1000), SearchLimitError);
    assert.throws(() => assertSearchComplete(new Array(1200).fill({}), 1000), /--repo/);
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

describe('#74 unresolved review threads', () => {
  it('counts only the threads that are not resolved', () => {
    assert.equal(countUnresolvedThreads([{ isResolved: true }, { isResolved: false }, { isResolved: false }]), 2);
    assert.equal(countUnresolvedThreads([]), 0);
    assert.equal(countUnresolvedThreads(), 0);
  });

  it('marks a GitHub PR with unresolved threads, and leaves a PR with none unmarked', () => {
    assert.equal(githubRecord('approvedClean', undefined, undefined, 2).unresolvedDiscussions, true);
    assert.equal(githubRecord('approvedClean').unresolvedDiscussions, false);
  });

  it('never routes an approved, clean PR with unresolved threads to merge: someone else\'s PR gets Request changes', () => {
    assert.equal(route('approvedClean').route, 'merge');
    const rec = classify(githubRecord('approvedClean', undefined, undefined, 3), OPTIONS);
    assert.equal(rec.route, 'request-changes');
    assert.match(rec.reasons.join(' '), /unresolved discussions: 3 open conversations/);
  });

  it('names who opened the open conversations', () => {
    const detail = { count: 2, authors: ['copilot-pull-request-reviewer', 'carol-reviewer'] };
    const rec = classify(githubRecord('approvedClean', undefined, undefined, detail), OPTIONS);
    assert.equal(rec.route, 'request-changes');
    assert.match(rec.reasons.join(' '), /2 open conversations from copilot-pull-request-reviewer, carol-reviewer/);
    assert.deepEqual(rec.unresolvedThreadAuthors, detail.authors);
  });

  it('lists each distinct author of an unresolved thread once and ignores resolved threads', () => {
    const thread = (isResolved, login) => ({ isResolved, comments: { nodes: [{ author: { login } }] } });
    assert.deepEqual(unresolvedThreadAuthors([thread(false, 'a'), thread(true, 'b'), thread(false, 'a'), thread(false, 'c')]), ['a', 'c']);
    assert.deepEqual(unresolvedThreadAuthors(), []);
  });

  it('sends the user\'s own PR with unresolved threads to pr-update, which resolves them', () => {
    const rec = classify(githubRecord('approvedClean', undefined, undefined, 2), { ...OPTIONS, me: 'alice-dev' });
    assert.equal(rec.route, 'update');
    assert.match(rec.reasons.join(' '), /unresolved discussions/);
  });

  it('routes a PR that is already in changes requested to update, not a second Request changes review', () => {
    const rec = classify(githubRecord('changesRequested', undefined, undefined, 2), OPTIONS);
    assert.equal(rec.route, 'update');
  });

  it('does not let open conversations on an unreviewed PR skip the Request changes review', () => {
    const rec = classify(githubRecord('unreviewed', undefined, undefined, 1), OPTIONS);
    assert.equal(rec.route, 'request-changes');
  });
});

describe('#74 approved PRs that still need a review', () => {
  it('routes an approved but BLOCKED PR with a requested reviewer to review, naming the reviewers', () => {
    const rec = route('approvedBlockedReviewRequested');
    assert.equal(rec.route, 'review');
    assert.deepEqual(rec.requestedReviewers, ['example-committers', 'dana-owner']);
    assert.match(rec.reasons.join(' '), /required review from example-committers, dana-owner/);
  });

  it('cannot supply the review on the user\'s own PR, and says who is missing', () => {
    const rec = classify(githubRecord('approvedBlockedReviewRequested'), { ...OPTIONS, me: 'alice-dev' });
    assert.equal(rec.route, 'skip');
    assert.match(rec.reasons.join(' '), /example-committers.*cannot approve your own PR/);
  });

  it('skips an approved BLOCKED PR with no requested reviewer and says a required review or rule is unmet', () => {
    const rec = route('approvedBlocked');
    assert.equal(rec.route, 'skip');
    assert.match(rec.reasons.join(' '), /BLOCKED, not CLEAN \(a required review or rule is unmet\)/);
  });

  it('still never merges an approved BLOCKED PR, whoever is requested', () => {
    assert.notEqual(route('approvedBlockedReviewRequested').route, 'merge');
  });
});

describe('#74 icebox issues', () => {
  it('holds a PR whose linked issue is labeled icebox, and names the issue', () => {
    const rec = classify(githubRecord('approvedClean', undefined, undefined, 0, { iceboxIssues: ['example-org/example-app#7'] }), OPTIONS);
    assert.equal(rec.route, 'hold');
    assert.match(rec.reasons.join(' '), /example-org\/example-app#7 is icebox/);
  });

  it('holds an unreviewed PR on an icebox issue too, so it never reaches a merge', () => {
    const rec = classify(githubRecord('unreviewed', undefined, undefined, 0, { iceboxIssues: ['example-org/example-app#7'] }), OPTIONS);
    assert.equal(rec.route, 'hold');
  });

  it('does not hold a PR with no icebox issue', () => {
    assert.equal(route('approvedClean').iceboxIssues.length, 0);
    assert.equal(route('approvedClean').route, 'merge');
  });
});

describe('#74 every issue a PR links is checked for icebox, not only the closing ones', () => {
  const refs = (pr) => linkedIssueRefs(pr, 'example-org/example-app').map((r) => `${r.repo}#${r.number}`);

  it('reads the closing references and the issues named with a keyword, in this repository or another', () => {
    const pr = {
      closingIssuesReferences: [{ number: 7 }],
      body: 'refs #8\n\nFixes example-org/other-app#9, related to #10. Part of: #11',
    };
    assert.deepEqual(refs(pr).sort(), [
      'example-org/example-app#10', 'example-org/example-app#11', 'example-org/example-app#7', 'example-org/example-app#8', 'example-org/other-app#9',
    ].sort());
  });

  it('counts an issue once, whichever way it is linked, and ignores a bare mention', () => {
    assert.deepEqual(refs({ closingIssuesReferences: [{ number: 7 }], body: 'Closes #7 and fixes example-org/example-app#7' }), ['example-org/example-app#7']);
    assert.deepEqual(refs({ body: 'This is like #12 but not the same, see the discussion in #13.' }), []);
  });

  it('ignores the example references inside the PR template\'s HTML comments', () => {
    const body = '## Related Issues\n<!--\n  * fixes #1\n  * fixes #2\n  * refs #3\n-->\nrefs #7';
    assert.deepEqual(refs({ body }), ['example-org/example-app#7']);
  });

  it('holds a PR whose only link to an icebox issue is a non-closing refs', async () => {
    const api = async (args) => ({ labels: args[1].endsWith('/7') ? [{ name: 'icebox' }] : [] });
    const found = await fetchIceboxIssues('example-org/example-app', linkedIssueRefs({ closingIssuesReferences: [], body: 'refs #7' }, 'example-org/example-app'), api);
    assert.deepEqual(found, ['example-org/example-app#7']);
    const rec = classify(githubRecord('approvedClean', undefined, undefined, 0, { iceboxIssues: found }), OPTIONS);
    assert.equal(rec.route, 'hold');
  });

  it('handles a PR with no body and no references', () => {
    assert.deepEqual(refs({}), []);
    assert.deepEqual(refs({ body: null, closingIssuesReferences: null }), []);
  });
});

describe('#74 the icebox lookup never mistakes a failure for "no icebox label"', () => {
  const failure = (text) => new CliCommandError(`gh api repos/example-org/example-app/issues/7 failed: ${text}`);
  const returning = (labels) => async () => ({ labels });
  const throwing = (error) => async () => { throw error; };

  it('reads the label names, whether gh gives names or objects', async () => {
    assert.deepEqual(await fetchIssueLabels('example-org/example-app', 7, returning([{ name: 'icebox' }, 'bug'])), ['icebox', 'bug']);
    assert.deepEqual(await fetchIssueLabels('example-org/example-app', 7, returning(undefined)), []);
  });

  it('treats an issue that does not exist or that the token cannot see as having no labels', async () => {
    for (const text of ['gh: Not Found (HTTP 404)', 'gh: Gone (HTTP 410)']) {
      assert.equal(isMissingResourceError(failure(text)), true, text);
      assert.deepEqual(await fetchIssueLabels('example-org/example-app', 7, throwing(failure(text))), []);
    }
  });

  it('fails the lookup on an outage, a rate limit, or a permission error, instead of reporting no labels', async () => {
    for (const text of ['gh: Bad Gateway (HTTP 502)', 'gh: API rate limit exceeded (HTTP 403)', 'gh: Resource not accessible (HTTP 403)', 'connection reset']) {
      assert.equal(isMissingResourceError(failure(text)), false, text);
      await assert.rejects(fetchIssueLabels('example-org/example-app', 7, throwing(failure(text))), CliCommandError, text);
    }
    await assert.rejects(fetchIssueLabels('example-org/example-app', 7, throwing(new TypeError('bug'))), TypeError);
  });

  it('names the icebox issues among several linked issues, using each issue\'s own repository', async () => {
    const asked = [];
    const api = async (args) => {
      asked.push(args[1]);
      return { labels: args[1].endsWith('/7') ? [{ name: 'Icebox' }] : [{ name: 'bug' }] };
    };
    const refs = [{ number: 7 }, { number: 8, repository: { nameWithOwner: 'example-org/other-app' } }];
    assert.deepEqual(await fetchIceboxIssues('example-org/example-app', refs, api), ['example-org/example-app#7']);
    assert.deepEqual(asked.sort(), ['repos/example-org/example-app/issues/7', 'repos/example-org/other-app/issues/8']);
  });

  it('lets a failed lookup for any linked issue fail the whole PR lookup, so the PR is reported as an error', async () => {
    const api = async (args) => {
      if (args[1].endsWith('/8')) throw failure('gh: Bad Gateway (HTTP 502)');
      return { labels: [] };
    };
    await assert.rejects(fetchIceboxIssues('example-org/example-app', [{ number: 7 }, { number: 8 }], api), CliCommandError);
  });
});

describe('#74 outside contributors', () => {
  it('marks a PR whose author is not a member or owner of the organization', () => {
    assert.equal(route('outsideContributor').outsideContributor, true);
    assert.equal(route('approvedClean').outsideContributor, false);
  });

  it('does not guess when GitHub does not say what the author is', () => {
    const rec = githubRecord('approvedClean');
    assert.equal(rec.outsideContributor, false);
  });

  it('marks a first-time contributor, whom the maintainers follow up with themselves', () => {
    for (const association of ['FIRST_TIME_CONTRIBUTOR', 'FIRST_TIMER']) {
      assert.equal(githubRecordPatched('approvedClean', { authorAssociation: association }).firstTimeContributor, true, association);
    }
    for (const association of ['CONTRIBUTOR', 'MEMBER', 'NONE']) {
      assert.equal(githubRecordPatched('approvedClean', { authorAssociation: association }).firstTimeContributor, false, association);
    }
  });
});

describe('#74 where a PR\'s branch lives', () => {
  it('is the PR\'s own repository for a branch in the same repository', () => {
    const rec = githubRecord('approvedClean');
    assert.equal(rec.isCrossRepository, false);
    assert.equal(rec.headRepo, 'example-org/example-app');
  });

  it('is the author\'s fork for a cross-repository PR', () => {
    const rec = githubRecordPatched('approvedClean', {
      isCrossRepository: true, headRepositoryOwner: { login: 'contributor' }, headRepository: { name: 'example-app' },
    });
    assert.equal(rec.isCrossRepository, true);
    assert.equal(rec.headRepo, 'contributor/example-app');
    assert.equal(rec.maintainerCanModify, undefined, 'the swarm never pushes to a fork, so it does not track maintainer edits');
  });
});

describe('#74 the keep-open list and the user\'s own drafts', () => {
  const keepOpen = new Set(['example-org/example-app#12']);

  it('nudges the user\'s own stale draft like any other', () => {
    const rec = route('draftIdle', { options: { ...OPTIONS, me: 'alice-dev' } });
    assert.equal(rec.mine, true);
    assert.equal(rec.route, 'nudge-draft');
  });

  it(`leaves a keep-open draft alone until it has been idle ${KEEP_OPEN_EXTRA_DAYS} days past the stale threshold`, () => {
    const early = route('draftIdle', { options: { ...OPTIONS, keepOpen } });
    assert.equal(early.stale, true);
    assert.equal(early.route, 'skip');
    assert.match(early.reasons.join(' '), /keep-open list; it is nudged after 44 idle days, idle 36 now/);
    const late = route('draftIdle', { options: { ...OPTIONS, keepOpen, staleDays: 14 - 10 } });
    assert.equal(late.route, 'nudge-draft', 'idle 36 days is past 4 + 30');
  });

  it('reads the list from a JSON file, matching case-insensitively, and treats a missing file as empty', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'pr-swarm-keep-'));
    try {
      const file = path.join(dir, 'keep-open.json');
      assert.equal((await loadKeepOpen(file)).size, 0);
      await writeFile(file, JSON.stringify(['Example-Org/Example-App#12']));
      assert.equal((await loadKeepOpen(file)).has('example-org/example-app#12'), true);
      await writeFile(file, '{"not": "a list"}');
      await assert.rejects(loadKeepOpen(file), TriageArgumentError);
      await writeFile(file, '["example-org/example-app"]');
      await assert.rejects(loadKeepOpen(file), /owner\/repo#number/);
      await writeFile(file, 'not json');
      await assert.rejects(loadKeepOpen(file), /not valid JSON/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('defaults the list to keep-open.json in the state directory', () => {
    const args = parseArgs(['--me', 'a', '--no-gitlab'], { PR_SWARM_STATE_DIR: '/state' });
    assert.equal(args.keepOpenFile, path.join('/state', 'keep-open.json'));
    assert.equal(parseArgs(['--me', 'a', '--no-gitlab', '--keep-open-file', '/x/k.json'], {}).keepOpenFile, '/x/k.json');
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
