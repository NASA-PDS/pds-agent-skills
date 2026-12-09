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
const RELEASE_TITLE_RE = /(?:^\s*(?:release|rc)\b)|(?:release candidate)/i;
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

// Flags that take one value, mapped to the option they set.
const TEXT_FLAGS = {
  '--me': 'me', '--me-gitlab': 'meGitlab', '--owner': 'owner', '--out': 'out',
  '--gitlab-host': 'gitlabHost', '--gitlab-group': 'gitlabGroup', '--report-file': 'reportFile',
};
const NUMBER_FLAGS = { '--stale-days': 'staleDays', '--report-window-days': 'reportWindowDays' };

function isPositiveNumber(value) {
  return Number.isFinite(value) && value > 0;
}

function validateArgs(args) {
  if (!isPositiveNumber(args.reportWindowDays)) {
    throw new TriageArgumentError('--report-window-days must be a positive number');
  }
  if (!args.me) throw new TriageArgumentError('--me <github-login> is required');
  if (args.gitlab && !args.gitlabHost) {
    throw new TriageArgumentError(
      'GitLab host not set: pass --gitlab-host, set PR_SWARM_GITLAB_HOST, or use --no-gitlab');
  }
  if (!isPositiveNumber(args.staleDays)) {
    throw new TriageArgumentError('--stale-days must be a positive number');
  }
}

export function parseArgs(argv, env = process.env) {
  const args = {
    owner: 'NASA-PDS', repos: [], me: null, meGitlab: null, out: null, staleDays: 14,
    gitlab: true, gitlabHost: env.PR_SWARM_GITLAB_HOST ?? null, gitlabGroup: 'nasa-pds',
    reportFile: null, reportWindowDays: 7,
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (Object.hasOwn(TEXT_FLAGS, flag)) {
      args[TEXT_FLAGS[flag]] = argv[++i];
    } else if (Object.hasOwn(NUMBER_FLAGS, flag)) {
      args[NUMBER_FLAGS[flag]] = Number(argv[++i]);
    } else if (flag === '--repo') {
      args.repos.push(argv[++i]);
    } else if (flag === '--no-gitlab') {
      args.gitlab = false;
    } else {
      throw new TriageArgumentError(`Unknown argument: ${flag}`);
    }
  }
  validateArgs(args);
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
  // Each lane takes the next unclaimed item, then calls itself, so at most CONCURRENCY run at once.
  async function lane() {
    if (next >= items.length) return;
    const i = next++;
    results[i] = await worker(items[i]);
    await lane();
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
  let reviewDecision = 'NONE';
  if (approved) reviewDecision = 'APPROVED';
  else if (hasReviewers) reviewDecision = 'REVIEW_REQUIRED';
  const [, repoPath] = mr.references.full.match(/^(.*)!\d+$/);
  return {
    provider: 'gitlab', repo: repoPath, number: mr.iid, title: mr.title, url: mr.web_url,
    author: mr.author.username, isDraft: Boolean(mr.draft), head: mr.sha,
    headRef: mr.source_branch, createdAt: mr.created_at, updatedAt: mr.updated_at,
    reviewDecision,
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

/** A routing decision: the route and the reasons behind it. */
function decision(route, ...reasons) {
  return { route, reasons };
}

function classifyDraft(rec, stale, idleDays) {
  return stale ? decision('nudge-draft', `draft idle ${idleDays} days`) : decision('skip', 'draft');
}

function needsChanges(rec) {
  return rec.reviewDecision === 'CHANGES_REQUESTED'
    || rec.changesRequestedBy.length > 0
    || rec.unresolvedDiscussions;
}

function changesReason(rec) {
  if (rec.unresolvedDiscussions) return 'unresolved discussions';
  return `changes requested by ${rec.changesRequestedBy.join(', ') || 'a reviewer'}`;
}

/** Conflicts, failing checks, requested changes, or a branch behind its base. Null when none apply. */
function classifyBlocked(rec, mine) {
  const fixer = mine ? 'update' : 'ping-author';
  if (rec.conflicting) return decision(fixer, 'merge conflict');
  if (rec.failingChecks.length) return decision(fixer, `failing checks: ${rec.failingChecks.join(', ')}`);
  if (needsChanges(rec)) return decision('update', changesReason(rec));
  if (rec.behind) return decision('update-branch', 'branch behind base');
  return null;
}

/** The merge gate for an approved PR. Only the last line routes to merge. */
function classifyApproved(rec) {
  if (rec.staleApproval) return decision('review', 'approval predates latest commit');
  if (rec.pendingChecks) return decision('skip', 'approved but checks still running');
  if (!rec.mergeClean) {
    return decision('skip', `approved but merge state is ${rec.mergeState}, not CLEAN`
      + ' (branch protection or code-owner review outstanding)');
  }
  if (isInfraRepo(rec.repo)) {
    return decision('escalate-human', 'approved and clean; infra repo needs human confirmation to merge');
  }
  if (!rec.approvalFreshnessKnown) {
    return decision('escalate-human', 'approval freshness unverifiable; needs human confirmation to merge');
  }
  return decision('merge', 'approved, approval current, checks green, merge state CLEAN');
}

function classifyUnreviewed(rec, mine) {
  const reasons = [rec.reviewDecision === 'NONE' ? 'no reviews' : `review decision ${rec.reviewDecision}`];
  if (mine) reasons.push('own PR: assess only, another reviewer must approve');
  return decision('review', ...reasons);
}

function decide(rec, { mine, stale, idleDays }) {
  if (rec.isDraft) return classifyDraft(rec, stale, idleDays);
  if (isReleasePr(rec)) return decision('escalate-human', 'release PR: never auto-merged');
  const blocked = classifyBlocked(rec, mine);
  if (blocked) return blocked;
  if (rec.reviewDecision === 'APPROVED') return classifyApproved(rec);
  return classifyUnreviewed(rec, mine);
}

export function classify(rec, { me, meGitlab, staleDays, now }) {
  const myLogin = rec.provider === 'gitlab' ? meGitlab : me;
  const mine = Boolean(myLogin) && rec.author.toLowerCase() === myLogin.toLowerCase();
  const idleDays = Math.floor((now - Date.parse(rec.updatedAt)) / DAY_MS);
  const ageDays = Math.floor((now - Date.parse(rec.createdAt)) / DAY_MS);
  const stale = idleDays >= staleDays;
  const { route, reasons } = decide(rec, { mine, stale, idleDays });
  return { ...rec, mine, idleDays, ageDays, stale, route, reasons };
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
  for (const r of records) {
    byRoute[r.route] ??= [];
    byRoute[r.route].push(`${r.repo}#${r.number ?? ''}`);
  }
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
  try {
    await main();
  } catch (err) {
    if (err instanceof TriageArgumentError || err instanceof CliCommandError) {
      console.error(err.message);
      process.exit(2);
    }
    console.error('Fatal error:', err);
    process.exit(1);
  }
}
