#!/usr/bin/env node
// Read-only triage of open, non-bot pull/merge requests on GitHub and GitLab.
// Writes nothing to either service.
//
// Usage:
//   node triage-prs.mjs --me <github-login> [--me-gitlab <gitlab-username>]
//        [--owner NASA-PDS] [--repo owner/name ...]
//        [--gitlab-host <host>] [--gitlab-group nasa-pds] [--no-gitlab]
//   The GitLab host defaults to the PR_SWARM_GITLAB_HOST environment variable.
//        [--stale-days 14] [--out triage.json]
//
// Routes: merge | update-branch | update | review | ping-author | nudge-draft
//         | escalate-human | skip | error
//
// Merge gate (all must hold): approved, approval newer than the last commit,
// all checks green, merge state CLEAN, not a release PR, not an infra repo.
// The script never bypasses branch protection; BLOCKED means "not mergeable".

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { writeFile, readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { filterByRecentReport } from './nudge-window.mjs';

const run = promisify(execFile);

export class TriageArgumentError extends Error {}
export class CliCommandError extends Error {}

const INFRA_REPO_RE = /(^|[-_])infra([-_]|$)|terraform/i;
// A release PR names itself as one ("Release sweeper 1.7.7", "Release candidate/1.7.7"),
// not any PR that mentions the word "release" somewhere in its title.
const RELEASE_TITLE_RE = /^\s*(release|rc)\b|release candidate/i;
const RELEASE_BRANCH_RE = /^(release|rc)[/_-]/i;
const BOT_RE = /dependabot|renovate|\[bot\]|^app\//i;

/** True when the PR names itself as a release (by title or by branch). */
export function isReleasePr({ title = '', headRef = '' }) {
  return RELEASE_TITLE_RE.test(title) || RELEASE_BRANCH_RE.test(headRef ?? '');
}

/** True when the repository (with or without an owner prefix) is an infrastructure repository. */
export function isInfraRepo(repo) {
  return INFRA_REPO_RE.test(String(repo).split('/').pop());
}
const CONCURRENCY = 6;
const DAY_MS = 24 * 60 * 60 * 1000;

export function parseArgs(argv, env = process.env) {
  const args = {
    owner: 'NASA-PDS', repos: [], me: null, meGitlab: null, out: null, staleDays: 14,
    gitlab: true, gitlabHost: env.PR_SWARM_GITLAB_HOST ?? null, gitlabGroup: 'nasa-pds',
    reportFile: null, reportWindowDays: 7,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--me') args.me = argv[++i];
    else if (a === '--me-gitlab') args.meGitlab = argv[++i];
    else if (a === '--owner') args.owner = argv[++i];
    else if (a === '--repo') args.repos.push(argv[++i]);
    else if (a === '--out') args.out = argv[++i];
    else if (a === '--stale-days') args.staleDays = Number(argv[++i]);
    else if (a === '--gitlab-host') args.gitlabHost = argv[++i];
    else if (a === '--gitlab-group') args.gitlabGroup = argv[++i];
    else if (a === '--no-gitlab') args.gitlab = false;
    else if (a === '--report-file') args.reportFile = argv[++i];
    else if (a === '--report-window-days') args.reportWindowDays = Number(argv[++i]);
    else throw new TriageArgumentError(`Unknown argument: ${a}`);
  }
  if (!Number.isFinite(args.reportWindowDays) || args.reportWindowDays <= 0) {
    throw new TriageArgumentError('--report-window-days must be a positive number');
  }
  if (!args.me) throw new TriageArgumentError('--me <github-login> is required');
  if (args.gitlab && !args.gitlabHost) {
    throw new TriageArgumentError(
      'GitLab host not set: pass --gitlab-host, set PR_SWARM_GITLAB_HOST, or use --no-gitlab');
  }
  if (!Number.isFinite(args.staleDays) || args.staleDays <= 0) {
    throw new TriageArgumentError('--stale-days must be a positive number');
  }
  return args;
}

async function cli(command, args) {
  try {
    const { stdout } = await run(command, args, { maxBuffer: 64 * 1024 * 1024 });
    return JSON.parse(stdout);
  } catch (err) {
    throw new CliCommandError(`${command} ${args.join(' ')} failed: ${err.stderr || err.message}`);
  }
}

async function pool(items, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function lane() {
    while (next < items.length) {
      const i = next++;
      results[i] = await worker(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, lane));
  return results;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- GitHub

/** Drop bot-authored entries from a `gh search prs` listing. */
export function excludeBotsGithub(listed) {
  return listed.filter((p) => !p.author?.is_bot && !BOT_RE.test(p.author?.login ?? ''));
}

async function listGithub({ owner, repos }) {
  const base = ['search', 'prs', '--state', 'open', '--limit', '500',
    '--json', 'number,repository,author,isDraft'];
  const scope = repos.length ? repos.flatMap((r) => ['--repo', r]) : ['--owner', owner];
  return excludeBotsGithub(await cli('gh', [...base, ...scope]));
}

async function loadGithub(repo, number) {
  const fields = 'number,title,author,isDraft,headRefName,headRefOid,mergeable,mergeStateStatus,'
    + 'reviewDecision,latestReviews,commits,statusCheckRollup,closingIssuesReferences,url,'
    + 'createdAt,updatedAt';
  const view = () => cli('gh', ['pr', 'view', String(number), '--repo', repo, '--json', fields]);
  let pr = await view();
  if (pr.mergeStateStatus === 'UNKNOWN') {
    await sleep(2000); // GitHub computes mergeability lazily.
    pr = await view();
  }
  return normalizeGithub(repo, pr);
}

export function normalizeGithub(repo, pr) {
  const failing = [];
  let pending = 0;
  for (const c of pr.statusCheckRollup ?? []) {
    if (c.__typename === 'StatusContext') {
      if (['FAILURE', 'ERROR'].includes(c.state)) failing.push(c.context);
      else if (c.state === 'PENDING') pending++;
    } else if (c.status !== 'COMPLETED') pending++;
    else if (['FAILURE', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(c.conclusion)) {
      failing.push(c.name);
    }
  }
  const reviews = pr.latestReviews ?? [];
  const approvals = reviews.filter((r) => r.state === 'APPROVED');
  const approvedAt = approvals.map((r) => r.submittedAt).sort().pop() ?? null;
  // gh leaves commit.oid empty, so compare timestamps instead of commit ids.
  // Merging the base branch in (what update-branch does) must not void an approval,
  // so only commits that are not base-branch merges count as changes after approval.
  const changedAfterApproval = approvedAt === null ? [] : (pr.commits ?? []).filter(
    (c) => c.committedDate > approvedAt
      && !/^Merge (branch|remote-tracking branch|pull request)\b/.test(c.messageHeadline ?? ''));
  const staleApproval = changedAfterApproval.length > 0;
  return {
    provider: 'github', repo, number: pr.number, title: pr.title, url: pr.url,
    author: pr.author?.login ?? 'unknown', isDraft: pr.isDraft, head: pr.headRefOid,
    headRef: pr.headRefName, createdAt: pr.createdAt, updatedAt: pr.updatedAt,
    reviewDecision: pr.reviewDecision || 'NONE',
    changesRequestedBy: reviews.filter((r) => r.state === 'CHANGES_REQUESTED').map((r) => r.author?.login),
    failingChecks: failing, pendingChecks: pending,
    conflicting: pr.mergeable === 'CONFLICTING' || pr.mergeStateStatus === 'DIRTY',
    behind: pr.mergeStateStatus === 'BEHIND',
    mergeClean: pr.mergeStateStatus === 'CLEAN', mergeState: pr.mergeStateStatus,
    staleApproval, approvalFreshnessKnown: true, unresolvedDiscussions: false,
    hasLinkedIssue: (pr.closingIssuesReferences ?? []).length > 0,
  };
}

// ---------------------------------------------------------------- GitLab

async function listGitlab({ gitlabHost, gitlabGroup }) {
  const all = [];
  for (let page = 1; ; page++) {
    const path = `groups/${encodeURIComponent(gitlabGroup)}/merge_requests`
      + `?state=opened&scope=all&per_page=100&page=${page}`;
    const batch = await cli('glab', ['api', '--hostname', gitlabHost, path]);
    all.push(...batch);
    if (batch.length < 100) break;
  }
  return excludeBotsGitlab(all);
}

/** Drop bot-authored entries from a GitLab merge request listing. */
export function excludeBotsGitlab(listed) {
  return listed.filter((m) => !m.author?.bot && !BOT_RE.test(m.author?.username ?? ''));
}

async function loadGitlab(host, mr) {
  const base = `projects/${mr.project_id}/merge_requests/${mr.iid}`;
  const [detail, approvals] = await Promise.all([
    cli('glab', ['api', '--hostname', host, base]),
    cli('glab', ['api', '--hostname', host, `${base}/approvals`]),
  ]);
  return normalizeGitlab(mr, detail, approvals);
}

/** Normalize a GitLab merge request (list entry, detail, and approvals payloads). */
export function normalizeGitlab(mr, detail, approvals) {
  const pipelineStatus = detail.head_pipeline?.status ?? null;
  const failing = ['failed', 'canceled'].includes(pipelineStatus) ? [`pipeline ${pipelineStatus}`] : [];
  const pending = ['created', 'pending', 'running', 'preparing', 'waiting_for_resource']
    .includes(pipelineStatus) ? 1 : 0;
  const status = detail.detailed_merge_status;
  const approved = (approvals.approved_by ?? []).length > 0 && (approvals.approvals_left ?? 0) === 0;
  const hasReviewers = (detail.reviewers ?? []).length > 0;
  const [, repoPath] = mr.references.full.match(/^(.*)!\d+$/);
  return {
    provider: 'gitlab', repo: repoPath, number: mr.iid, title: mr.title, url: mr.web_url,
    author: mr.author.username, isDraft: Boolean(mr.draft), head: mr.sha,
    headRef: mr.source_branch, createdAt: mr.created_at, updatedAt: mr.updated_at,
    reviewDecision: approved ? 'APPROVED' : (hasReviewers ? 'REVIEW_REQUIRED' : 'NONE'),
    changesRequestedBy: [], failingChecks: failing, pendingChecks: pending,
    conflicting: Boolean(detail.has_conflicts) || status === 'conflict',
    behind: status === 'need_rebase',
    mergeClean: status === 'mergeable', mergeState: status,
    // GitLab exposes no approval timestamp here, so freshness cannot be verified.
    staleApproval: false, approvalFreshnessKnown: false,
    unresolvedDiscussions: status === 'discussions_not_resolved',
    hasLinkedIssue: /(fixes|closes|resolves|refs)\s+\S*#\d+/i.test(`${mr.title} ${mr.description ?? ''}`),
  };
}

// -------------------------------------------------------- classification

export function classify(rec, { me, meGitlab, staleDays, now }) {
  const reasons = [];
  const myLogin = rec.provider === 'gitlab' ? meGitlab : me;
  const mine = Boolean(myLogin) && rec.author.toLowerCase() === myLogin.toLowerCase();
  const idleDays = Math.floor((now - Date.parse(rec.updatedAt)) / DAY_MS);
  const ageDays = Math.floor((now - Date.parse(rec.createdAt)) / DAY_MS);
  const stale = idleDays >= staleDays;
  const out = (route) => ({ ...rec, mine, idleDays, ageDays, stale, route, reasons });

  if (rec.isDraft) {
    if (stale) {
      reasons.push(`draft idle ${idleDays} days`);
      return out('nudge-draft');
    }
    reasons.push('draft');
    return out('skip');
  }
  const infraRepo = isInfraRepo(rec.repo);
  if (isReleasePr(rec)) {
    reasons.push('release PR: never auto-merged');
    return out('escalate-human');
  }
  if (rec.conflicting) {
    reasons.push('merge conflict');
    return out(mine ? 'update' : 'ping-author');
  }
  if (rec.failingChecks.length) {
    reasons.push(`failing checks: ${rec.failingChecks.join(', ')}`);
    return out(mine ? 'update' : 'ping-author');
  }
  if (rec.reviewDecision === 'CHANGES_REQUESTED' || rec.changesRequestedBy.length
      || rec.unresolvedDiscussions) {
    reasons.push(rec.unresolvedDiscussions ? 'unresolved discussions'
      : `changes requested by ${rec.changesRequestedBy.join(', ') || 'a reviewer'}`);
    return out('update');
  }
  if (rec.behind) {
    reasons.push('branch behind base');
    return out('update-branch');
  }
  if (rec.reviewDecision === 'APPROVED') {
    if (rec.staleApproval) {
      reasons.push('approval predates latest commit');
      return out('review');
    }
    if (rec.pendingChecks) {
      reasons.push('approved but checks still running');
      return out('skip');
    }
    if (!rec.mergeClean) {
      reasons.push(`approved but merge state is ${rec.mergeState}, not CLEAN`
        + ' (branch protection or code-owner review outstanding)');
      return out('skip');
    }
    if (infraRepo) {
      reasons.push('approved and clean; infra repo needs human confirmation to merge');
      return out('escalate-human');
    }
    if (!rec.approvalFreshnessKnown) {
      reasons.push('approval freshness unverifiable; needs human confirmation to merge');
      return out('escalate-human');
    }
    reasons.push('approved, approval current, checks green, merge state CLEAN');
    return out('merge');
  }
  reasons.push(rec.reviewDecision === 'NONE' ? 'no reviews' : `review decision ${rec.reviewDecision}`);
  if (mine) reasons.push('own PR: assess only, another reviewer must approve');
  return out('review');
}

// ------------------------------------------------------------------ main

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const now = Date.now();
  const opts = { me: args.me, meGitlab: args.meGitlab, staleDays: args.staleDays, now };

  const ghListed = await listGithub(args);
  const glListed = args.gitlab ? await listGitlab(args) : [];

  const jobs = [
    ...ghListed.map((p) => ({ label: `${p.repository.nameWithOwner}#${p.number}`,
      load: () => loadGithub(p.repository.nameWithOwner, p.number) })),
    ...glListed.map((m) => ({ label: `${m.references.full}`,
      load: () => loadGitlab(args.gitlabHost, m) })),
  ];

  let records = await pool(jobs, async (job) => {
    try {
      return classify(await job.load(), opts);
    } catch (err) {
      if (!(err instanceof CliCommandError)) throw err;
      return { repo: job.label, route: 'error', reasons: [err.message], stale: false };
    }
  });

  if (args.reportFile) {
    let flagged;
    try {
      flagged = JSON.parse(await readFile(args.reportFile, 'utf8'));
    } catch (err) {
      if (!(err instanceof SyntaxError) && err.code !== 'ENOENT') throw err;
      throw new TriageArgumentError(`--report-file is not readable JSON: ${args.reportFile}`);
    }
    records = filterByRecentReport(records, flagged, args.reportWindowDays, now);
  }

  const byRoute = {};
  for (const r of records) (byRoute[r.route] ??= []).push(`${r.repo}#${r.number ?? ''}`);
  const stalest = records
    .filter((r) => r.stale && r.route !== 'error')
    .sort((a, b) => b.idleDays - a.idleDays)
    .map((r) => ({ pr: `${r.repo}#${r.number}`, route: r.route, idleDays: r.idleDays, draft: r.isDraft }));

  const output = {
    generatedAt: new Date(now).toISOString(), staleDays: args.staleDays,
    total: records.length, byRoute, stalest, records,
  };
  if (args.out) await writeFile(args.out, JSON.stringify(output, null, 2));
  console.log(JSON.stringify({ total: output.total, counts: Object.fromEntries(
    Object.entries(byRoute).map(([k, v]) => [k, v.length])), stalest: stalest.slice(0, 15) }, null, 2));
}

// Run only when executed directly, so tests can import the pure functions.
const invokedDirectly = Boolean(process.argv[1])
  && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);

if (invokedDirectly) {
  main().catch((err) => {
    if (err instanceof TriageArgumentError || err instanceof CliCommandError) {
      console.error(err.message);
      process.exit(2);
    }
    console.error('Fatal error:', err);
    process.exit(1);
  });
}
