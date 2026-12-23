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
//        [--keep-open-file <file>]   (default: keep-open.json in $PR_SWARM_STATE_DIR; absent means empty)
//        [--products-file <file>]    (a local copy of pds-products.yaml; default: NASA-PDS/.github, cached 7 days)
//        [--include-ignored]         (classify repositories outside the PDS EN products too, for reports only:
//                                     the swarm never writes to them)
//
// Only repositories of PDS EN products are worked: a repository in an `ignore: true` product (another node, an
// external dependency), in the forked repositories list, or in no product is routed to `skip`.
//
// Routes: merge | update-branch | update | request-changes | review | ping-author | nudge-draft | hold
//         | escalate-human | skip | error
//
// Merge gate (all must hold): approved, approval newer than the last commit,
// all checks green, merge state CLEAN, not a release PR, not an infra repo.
// The script never bypasses branch protection; BLOCKED means "not mergeable".

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { writeFile, readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { filterByRecentReport } from './nudge-window.mjs';
import { SCOPE, ScopeError, loadScope } from './scope.mjs';

const run = promisify(execFile);

export class TriageArgumentError extends Error {}
export class CliCommandError extends Error {}
export class SearchLimitError extends CliCommandError {}

// Any repository name containing "infra" or "terraform" (infra, pds-infrastructure, tenant-infra-deploy).
// A false match only escalates a PR to the user, which is the safe direction.
const INFRA_REPO_RE = /infra|terraform/i;
const SEARCH_LIMIT = 1000; // the most `gh search prs` returns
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
// A draft on the keep-open list is nudged only this many days after the normal stale threshold.
export const KEEP_OPEN_EXTRA_DAYS = 30;

// Flags that take one value, mapped to the option they set.
const TEXT_FLAGS = {
  '--me': 'me', '--me-gitlab': 'meGitlab', '--owner': 'owner', '--out': 'out',
  '--gitlab-host': 'gitlabHost', '--gitlab-group': 'gitlabGroup', '--report-file': 'reportFile',
  '--keep-open-file': 'keepOpenFile', '--products-file': 'productsFile',
};

/** The default keep-open list: `keep-open.json` in the swarm's state directory. */
function defaultKeepOpenFile(env) {
  return path.join(env.PR_SWARM_STATE_DIR ?? path.join(env.HOME ?? homedir(), '.pr-swarm'), 'keep-open.json');
}

/**
 * Read the keep-open list: a JSON array of "owner/repo#number" for drafts the user wants left open for now.
 * An absent file means an empty list; a file that is not a list of such strings is an error.
 * @returns {Promise<Set<string>>} lower-case locators
 */
export async function loadKeepOpen(file) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return new Set();
    throw err;
  }
  let list;
  try {
    list = JSON.parse(text);
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    throw new TriageArgumentError(`--keep-open-file is not valid JSON: ${file}`);
  }
  if (!Array.isArray(list) || list.some((e) => typeof e !== 'string' || !/^[^/\s]+\/[^#\s]+#\d+$/.test(e))) {
    throw new TriageArgumentError(`--keep-open-file must be a JSON array of "owner/repo#number": ${file}`);
  }
  return new Set(list.map((e) => e.toLowerCase()));
}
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

/** The value after a flag. A missing value, or another flag in its place, is an error, so a typo cannot swallow the next flag. */
function valueAfter(argv, i, flag) {
  const value = argv[i + 1];
  if (value === undefined || value.startsWith('--')) throw new TriageArgumentError(`${flag} needs a value`);
  return value;
}

export function parseArgs(argv, env = process.env) {
  const args = {
    owner: 'NASA-PDS', repos: [], me: null, meGitlab: null, out: null, staleDays: 14,
    gitlab: true, gitlabHost: env.PR_SWARM_GITLAB_HOST ?? null, gitlabGroup: 'nasa-pds',
    reportFile: null, reportWindowDays: 7, keepOpenFile: defaultKeepOpenFile(env),
    productsFile: null, includeIgnored: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (Object.hasOwn(TEXT_FLAGS, flag)) {
      args[TEXT_FLAGS[flag]] = valueAfter(argv, i, flag);
      i++;
    } else if (Object.hasOwn(NUMBER_FLAGS, flag)) {
      args[NUMBER_FLAGS[flag]] = Number(valueAfter(argv, i, flag));
      i++;
    } else if (flag === '--repo') {
      args.repos.push(valueAfter(argv, i, flag));
      i++;
    } else if (flag === '--no-gitlab') {
      args.gitlab = false;
    } else if (flag === '--include-ignored') {
      args.includeIgnored = true;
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

/** Fail loudly when a search hit its cap, instead of silently classifying only part of the queue. */
export function assertSearchComplete(listed, limit = SEARCH_LIMIT) {
  if (listed.length >= limit) {
    throw new SearchLimitError(
      `The GitHub search returned ${listed.length} PRs, its limit. Narrow the run with --repo so no PR is skipped.`);
  }
}

async function listGithub({ owner, repos }) {
  const base = ['search', 'prs', '--state', 'open', '--limit', String(SEARCH_LIMIT),
    '--json', 'number,repository,author,isDraft'];
  // `gh search prs --owner` filters on repository owner (see `gh search prs --help`); use one scope or the other,
  // because gh ORs `--owner` and `--repo` when both are given.
  const scope = repos.length ? repos.flatMap((r) => ['--repo', r]) : ['--owner', owner];
  const listed = await cli('gh', [...base, ...scope]);
  assertSearchComplete(listed);
  return excludeBotsGithub(listed);
}

/**
 * True when the commit is a merge of the PR's base branch into the PR branch: it has two parents and
 * its second parent is already contained in the base branch. A commit subject proves nothing.
 */
async function isBaseBranchMerge(repo, baseRef, oid) {
  const commit = await cli('gh', ['api', `repos/${repo}/commits/${oid}`]);
  if ((commit.parents ?? []).length !== 2) return false;
  const merged = commit.parents[1].sha;
  const comparison = await cli('gh', ['api', `repos/${repo}/compare/${encodeURIComponent(baseRef)}...${merged}`]);
  return comparison.status === 'behind' || comparison.status === 'identical';
}

/** The commits made after the latest approval that merge the base branch in, confirmed by ancestry. */
async function verifiedBaseMergesFor(repo, pr) {
  const approvedAt = latestApprovalTime(pr.latestReviews);
  if (approvedAt === null) return new Set();
  const later = (pr.commits ?? []).filter((c) => c.committedDate > approvedAt && c.oid);
  const confirmed = await Promise.all(
    later.map(async (c) => ((await isBaseBranchMerge(repo, pr.baseRefName, c.oid)) ? c.oid : null)));
  return new Set(confirmed.filter(Boolean));
}

const THREADS_QUERY = 'query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name)'
  + '{pullRequest(number:$number){reviewThreads(first:100,after:$after){pageInfo{hasNextPage endCursor} '
  + 'nodes{id isResolved comments(first:1){nodes{author{login}}}}}}}}';

/** How many of these review threads are not resolved. */
export function countUnresolvedThreads(threads = []) {
  return threads.filter((t) => !t.isResolved).length;
}

/** The distinct logins that opened the unresolved threads, in the order first seen. */
export function unresolvedThreadAuthors(threads = []) {
  const logins = threads.filter((t) => !t.isResolved).map((t) => t.comments?.nodes?.[0]?.author?.login).filter(Boolean);
  return [...new Set(logins)];
}

/** The unresolved review threads of a GitHub PR, reading every page: how many, who opened them, and their ids. */
async function fetchUnresolvedThreads(repo, number) {
  const [owner, name] = repo.split('/');
  const open = [];
  let after = null;
  do {
    const args = ['api', 'graphql', '-f', `query=${THREADS_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`,
      '-F', `number=${number}`, ...(after ? ['-f', `after=${after}`] : [])];
    const { pageInfo, nodes } = (await cli('gh', args)).data.repository.pullRequest.reviewThreads;
    open.push(...nodes.filter((t) => !t.isResolved));
    after = pageInfo.hasNextPage ? pageInfo.endCursor : null;
  } while (after);
  return { count: open.length, authors: unresolvedThreadAuthors(open), threadIds: open.map((t) => t.id) };
}

// Copilot's reviews are read with their commit ids, because `gh pr view` leaves the commit empty: a review counts for the
// current head only when its commit is the head. Reviews come newest page first and the walk stops at the first match.
const COPILOT_REVIEWS_QUERY = 'query($owner: String!, $name: String!, $number: Int!, $before: String) { repository(owner: $owner, name: $name) '
  + '{ pullRequest(number: $number) { headRefOid reviewRequests(first: 50) { nodes { requestedReviewer { __typename ... on Bot { login } '
  + '... on User { login } ... on Mannequin { login } ... on Team { slug } } } } reviews(last: 100, before: $before) '
  + '{ pageInfo { hasPreviousPage startCursor } nodes { author { login } submittedAt commit { oid } } } } } }';
const COPILOT_REVIEW_PAGES = 10;

/**
 * Copilot's review state of a GitHub PR: the reviews (author, commit id, time) read newest first until one covers the
 * current head or the pages run out, and the logins requested to review. A review with no usable commit id is kept as it
 * is and never matches the head.
 * @param {string} repo owner/name
 * @param {number} number
 * @param {(args: string[]) => Promise<object>} [api] runs `gh` with these arguments and parses the JSON
 * @returns {Promise<{headRefOid: string, requested: string[], reviews: {login: string|null, commitOid: string|null, submittedAt: string|null}[]}>}
 */
export async function fetchCopilotState(repo, number, api = (args) => cli('gh', args)) {
  const [owner, name] = repo.split('/');
  const reviews = [];
  let requested = [];
  let headRefOid = null;
  let before = null;
  for (let page = 0; page < COPILOT_REVIEW_PAGES; page++) {
    const args = ['api', 'graphql', '-f', `query=${COPILOT_REVIEWS_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`,
      '-F', `number=${number}`, ...(before ? ['-f', `before=${before}`] : [])];
    const pr = (await api(args)).data.repository.pullRequest;
    headRefOid = pr.headRefOid;
    if (page === 0) requested = (pr.reviewRequests?.nodes ?? []).map((n) => n.requestedReviewer?.login ?? n.requestedReviewer?.slug).filter(Boolean);
    const nodes = [...(pr.reviews?.nodes ?? [])].reverse();
    reviews.push(...nodes.map((r) => ({
      login: r.author?.login ?? null, commitOid: typeof r.commit?.oid === 'string' && r.commit.oid !== '' ? r.commit.oid : null,
      submittedAt: r.submittedAt ?? null,
    })));
    if (nodes.some((r) => isCopilotLogin(r.author?.login) && r.commit?.oid && r.commit.oid === headRefOid)) break;
    if (!pr.reviews?.pageInfo?.hasPreviousPage) break;
    before = pr.reviews.pageInfo.startCursor;
  }
  return { headRefOid, requested, reviews };
}

/** True when `gh api` reports that the resource does not exist (404) or is gone (410), not an outage or a limit. */
export function isMissingResourceError(err) {
  return err instanceof CliCommandError && /HTTP (404|410)\b/.test(err.message);
}

/**
 * The label names of an issue. An issue that does not exist, or that the token cannot see, has no labels to read.
 * Any other failure (an outage, a rate limit, a permission error) is not "no labels": it is rethrown, so the PR is
 * reported as an error for a human to look at, and is not treated as free of an icebox label.
 * @param {string} issueRepo owner/name
 * @param {number} issueNumber
 * @param {(args: string[]) => Promise<object>} [api] runs `gh` with these arguments and parses the JSON
 */
export async function fetchIssueLabels(issueRepo, issueNumber, api = (args) => cli('gh', args)) {
  try {
    const issue = await api(['api', `repos/${issueRepo}/issues/${issueNumber}`]);
    return (issue.labels ?? []).map((l) => (typeof l === 'string' ? l : l.name));
  } catch (err) {
    if (isMissingResourceError(err)) return [];
    throw err;
  }
}

// "fixes #7", "Closes owner/repo#7", "refs #7", "related to #7", "part of #7": the ways a PR points at an issue.
const ISSUE_REFERENCE_RE = /\b(?:fix(?:es|ed)?|close[sd]?|resolve[sd]?|refs?|references?|relat(?:es|ed) to|part of)\s*:?\s+((?:[\w.-]+\/[\w.-]+)?#\d+)/gi;

/**
 * Every issue a PR links: GitHub's closing references plus the issues the description names with a keyword such as
 * `refs #7`, which GitHub does not count as closing. HTML comments are ignored, because the PR template's own
 * instructions contain example references such as "fixes #1".
 * @returns {{repo: string, number: number}[]} without duplicates
 */
export function linkedIssueRefs(pr, prRepo) {
  const found = new Map();
  const add = (repo, number) => found.set(`${repo.toLowerCase()}#${number}`, { repo, number });
  for (const ref of pr.closingIssuesReferences ?? []) add(issueRepoOf(ref, prRepo), ref.number);
  const body = String(pr.body ?? '').replace(/<!--[\s\S]*?-->/g, '');
  for (const [, token] of body.matchAll(ISSUE_REFERENCE_RE)) {
    const [repo, number] = token.split('#');
    add(repo || prRepo, Number(number));
  }
  return [...found.values()];
}

/** The repository of an issue reference; a reference without one is in the PR's own repository. */
function issueRepoOf(ref, prRepo) {
  if (ref.repo) return ref.repo;
  const r = ref.repository;
  if (r?.nameWithOwner) return r.nameWithOwner;
  return r?.owner?.login && r?.name ? `${r.owner.login}/${r.name}` : prRepo;
}

/** The linked issues that carry the `icebox` label, as "owner/repo#number". A failed lookup is thrown, not skipped. */
export async function fetchIceboxIssues(prRepo, closingRefs = [], api = undefined) {
  const found = await Promise.all(closingRefs.map(async (ref) => {
    const issueRepo = issueRepoOf(ref, prRepo);
    const labels = await fetchIssueLabels(issueRepo, ref.number, api);
    return labels.some((l) => l.toLowerCase() === 'icebox') ? `${issueRepo}#${ref.number}` : null;
  }));
  return found.filter(Boolean);
}

/** Load one GitHub PR and normalize it; used by triage and by `perform` to re-check a PR before a merge. */
export async function loadGithub(repo, number) {
  const fields = 'number,title,author,isDraft,headRefName,baseRefName,headRefOid,mergeable,mergeStateStatus,'
    + 'reviewDecision,latestReviews,reviewRequests,isCrossRepository,headRepository,headRepositoryOwner,'
    + 'commits,statusCheckRollup,'
    + 'closingIssuesReferences,body,url,createdAt,updatedAt';
  const view = () => cli('gh', ['pr', 'view', String(number), '--repo', repo, '--json', fields]);
  let pr = await view();
  if (pr.mergeStateStatus === 'UNKNOWN') {
    await sleep(2000); // GitHub computes mergeability lazily.
    pr = await view();
  }
  // `gh pr view` has no author association; the REST pull request endpoint does.
  const [baseMerges, unresolvedThreads, iceboxIssues, rest, copilot] = await Promise.all([
    verifiedBaseMergesFor(repo, pr), fetchUnresolvedThreads(repo, number), fetchIceboxIssues(repo, linkedIssueRefs(pr, repo)),
    cli('gh', ['api', `repos/${repo}/pulls/${number}`]), fetchCopilotState(repo, number)]);
  return normalizeGithub(repo, { ...pr, authorAssociation: rest.author_association }, baseMerges, unresolvedThreads, { iceboxIssues, copilot });
}

// The only completed conclusions that count as green. GitHub itself treats NEUTRAL and SKIPPED as passing
// (a conditional job that did not run), and the merge state must also be CLEAN. Anything else, including a
// value GitHub adds later or a missing one, is not green.
const GREEN_CONCLUSIONS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);

/** Count the checks that failed or are not finished. EXPECTED means a required check has not reported. */
function summarizeChecks(rollup = []) {
  const failing = [];
  let pending = 0;
  for (const c of rollup) {
    if (c.__typename === 'StatusContext') {
      // Only SUCCESS is green: FAILURE, ERROR, and any state GitHub adds later are not.
      if (c.state === 'PENDING' || c.state === 'EXPECTED') pending++;
      else if (c.state !== 'SUCCESS') failing.push(c.context);
    } else if (c.status !== 'COMPLETED') {
      pending++;
    } else if (!GREEN_CONCLUSIONS.has(c.conclusion)) {
      failing.push(c.name);
    }
  }
  return { failing, pending };
}

/** True for a bot or app account by its login: a dependency bot, a GitHub App, or Copilot. */
export function isBotLogin(login) {
  return !login || BOT_RE.test(login) || /copilot/i.test(login);
}

/** True for the Copilot reviewer account (`copilot-pull-request-reviewer`) or Copilot as a requested reviewer. */
function isCopilotLogin(login) {
  return /copilot/i.test(login ?? '');
}

/** True for a bot or app account (a dependency bot, a GitHub App, Copilot), or when the login is unknown. */
function isAutomationLogin(login) {
  return !login || BOT_RE.test(login) || /copilot/i.test(login);
}

/** The time of the latest approval by a person, or null when there is none. */
export function latestApprovalTime(latestReviews) {
  // An approval from an automation account never authorizes a merge: only a person, or the agent review the user directs
  // (posted under the user's own login), counts.
  const times = (latestReviews ?? [])
    .filter((r) => r.state === 'APPROVED' && !isAutomationLogin(r.author?.login)).map((r) => r.submittedAt);
  return times.sort().pop() ?? null;
}

/**
 * Normalize a `gh pr view` payload.
 * @param {string} repo owner/name
 * @param {object} pr the payload
 * @param {Set<string>} [verifiedBaseMerges] commit ids confirmed as merges of the base branch; any other
 *   commit made after the latest approval voids it (gh leaves commit.oid on reviews empty, so time is compared)
 * @param {number|{count: number, authors?: string[], threadIds?: string[]}} [unresolvedThreads] review threads not yet
 *   resolved (a count, or the detail from GitHub); any of them keeps a PR from `merge`
 * @param {{iceboxIssues?: string[], copilot?: {reviews: {login: string|null, commitOid: string|null}[], requested?: string[]}}} [extras]
 *   linked issues carrying the `icebox` label, as "owner/repo#number"; and Copilot's reviews with their commit ids and
 *   the reviewers requested (from `fetchCopilotState`). Without `copilot`, Copilot counts as not having reviewed the head.
 */
export function normalizeGithub(repo, pr, verifiedBaseMerges = new Set(), unresolvedThreads = 0, extras = {}) {
  const threads = typeof unresolvedThreads === 'number' ? { count: unresolvedThreads } : unresolvedThreads;
  const { failing, pending } = summarizeChecks(pr.statusCheckRollup);
  const reviews = pr.latestReviews ?? [];
  const approvedAt = latestApprovalTime(reviews);
  const changedAfterApproval = approvedAt === null ? [] : (pr.commits ?? []).filter(
    (c) => c.committedDate > approvedAt && !verifiedBaseMerges.has(c.oid));
  const staleApproval = changedAfterApproval.length > 0;
  // An approved PR whose approval has no usable time cannot be compared with its commits, so nothing proves the
  // approval is current. That is "unverifiable", never "current".
  // A review covers the current head only when its own commit id is the head; a review without a usable commit id does not.
  const copilotReviewedHead = Boolean(pr.headRefOid) && (extras.copilot?.reviews ?? []).some(
    (r) => isCopilotLogin(r.login) && typeof r.commitOid === 'string' && r.commitOid !== '' && r.commitOid === pr.headRefOid);
  const approvalTimeUsable = approvedAt !== null && Number.isFinite(Date.parse(approvedAt));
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
    staleApproval, approvalFreshnessKnown: pr.reviewDecision !== 'APPROVED' || approvalTimeUsable,
    unresolvedDiscussions: threads.count > 0,
    unresolvedThreadCount: threads.count, unresolvedThreadAuthors: threads.authors ?? [],
    unresolvedThreadIds: threads.threadIds ?? [],
    hasLinkedIssue: (pr.closingIssuesReferences ?? []).length > 0,
    iceboxIssues: extras.iceboxIssues ?? [],
    // Reviews still requested: a user login or a team slug. A required review that is missing shows up here.
    requestedReviewers: (pr.reviewRequests ?? []).map((r) => r.login ?? r.slug ?? r.name).filter(Boolean),
    // Anyone who is not a member or owner of the organization. Unknown when GitHub does not say.
    outsideContributor: pr.authorAssociation ? !['MEMBER', 'OWNER'].includes(pr.authorAssociation) : false,
    // A first PR to the repository: the swarm leaves the follow-up (reminders included) to the maintainers.
    firstTimeContributor: ['FIRST_TIME_CONTRIBUTOR', 'FIRST_TIMER'].includes(pr.authorAssociation),
    // A contributor's fork: the swarm comments and reviews there, and never pushes to its branch.
    isCrossRepository: Boolean(pr.isCrossRepository),
    // Whether Copilot reviewed the current head (a review whose commit is the head) and whether it is a requested
    // reviewer. For a PR the swarm reviews, neither means the swarm requests Copilot.
    copilotReviewedHead,
    copilotRequested: (pr.reviewRequests ?? []).some((r) => isCopilotLogin(r.login ?? r.slug ?? r.name))
      || (extras.copilot?.requested ?? []).some(isCopilotLogin),
    // The repository that holds the PR's branch: the fork for a cross-repository PR, otherwise the PR's own repository.
    headRepo: pr.isCrossRepository && pr.headRepositoryOwner?.login && pr.headRepository?.name
      ? `${pr.headRepositoryOwner.login}/${pr.headRepository.name}` : repo,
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
    unresolvedThreadCount: status === 'discussions_not_resolved' ? 1 : 0, unresolvedThreadAuthors: [], unresolvedThreadIds: [],
    hasLinkedIssue: /(fixes|closes|resolves|refs)\s+\S*#\d+/i.test(`${mr.title} ${mr.description ?? ''}`),
    iceboxIssues: [], requestedReviewers: (detail.reviewers ?? []).map((r) => r.username).filter(Boolean),
    outsideContributor: false, firstTimeContributor: false,
    isCrossRepository: false, copilotReviewedHead: false, copilotRequested: false,
  };
}

// -------------------------------------------------------- classification

const REVIEWED_ROUTES = new Set(['review', 'request-changes']);

/** A routing decision: the route and the reasons behind it. */
function decision(route, ...reasons) {
  return { route, reasons };
}

/**
 * A stale draft is nudged. A draft on the keep-open list (a draft the user wants left open for now) is nudged only
 * after the stale threshold plus KEEP_OPEN_EXTRA_DAYS. The user's own drafts are nudged like any other.
 */
function classifyDraft(rec, { stale, idleDays, staleDays, keepOpen }) {
  if (keepOpen) {
    const threshold = staleDays + KEEP_OPEN_EXTRA_DAYS;
    return idleDays >= threshold
      ? decision('nudge-draft', `draft idle ${idleDays} days (on the keep-open list, nudged after ${threshold})`)
      : decision('skip', `draft on the keep-open list; it is nudged after ${threshold} idle days, idle ${idleDays} now`);
  }
  return stale ? decision('nudge-draft', `draft idle ${idleDays} days`) : decision('skip', 'draft');
}

function needsChanges(rec) {
  return rec.reviewDecision === 'CHANGES_REQUESTED'
    || rec.changesRequestedBy.length > 0
    || rec.unresolvedDiscussions;
}

function changesReason(rec) {
  if (rec.unresolvedDiscussions) return unresolvedReason(rec);
  return `changes requested by ${rec.changesRequestedBy.join(', ') || 'a reviewer'}`;
}

/** The open review conversations, with how many and who opened them. */
function unresolvedReason(rec) {
  const count = rec.unresolvedThreadCount || 1;
  const from = rec.unresolvedThreadAuthors?.length ? ` from ${rec.unresolvedThreadAuthors.join(', ')}` : '';
  return `unresolved discussions: ${count} open conversation${count === 1 ? '' : 's'}${from}`;
}

/**
 * Open conversations on someone else's PR that is not yet in "changes requested": the PR must be, so the swarm
 * submits one Request changes review that names them. The user's own PR goes to `pr-update` instead, which
 * resolves each conversation with a fix or a rationale.
 */
function openConversationsOnOthersPr(rec, mine) {
  return rec.unresolvedDiscussions && !mine
    && rec.reviewDecision !== 'CHANGES_REQUESTED' && rec.changesRequestedBy.length === 0;
}

/** Conflicts, failing checks, requested changes, or a branch behind its base. Null when none apply. */
function classifyBlocked(rec, mine) {
  const fixer = mine ? 'update' : 'ping-author';
  if (rec.conflicting) return decision(fixer, 'merge conflict');
  if (rec.failingChecks.length) return decision(fixer, `failing checks: ${rec.failingChecks.join(', ')}`);
  if (openConversationsOnOthersPr(rec, mine)) return decision('request-changes', unresolvedReason(rec));
  if (needsChanges(rec)) return decision('update', changesReason(rec));
  if (rec.behind) return decision('update-branch', 'branch behind base');
  return null;
}

/**
 * An approved PR that is not CLEAN. When the merge state is BLOCKED and a review is still requested (a code owner or
 * another required reviewer), the swarm can supply it as the user after verifying the PR, so the PR goes to `review`.
 * It names the missing reviewers either way. The user cannot approve their own PR.
 */
function classifyNotClean(rec, mine) {
  const who = rec.requestedReviewers ?? [];
  if (rec.mergeState === 'BLOCKED' && who.length > 0) {
    if (mine) return decision('skip', `approved, but a required review from ${who.join(', ')} is outstanding; you cannot approve your own PR`);
    return decision('review',
      `approved, but the merge state is BLOCKED until a required review from ${who.join(', ')} is given; the swarm can supply it after verification`);
  }
  const missing = who.length > 0 ? ` (review requested from ${who.join(', ')})` : ' (a required review or rule is unmet)';
  return decision('skip', `approved but merge state is ${rec.mergeState}, not CLEAN${missing}`);
}

/** The merge gate for an approved PR. Only the last line routes to merge. */
function classifyApproved(rec, mine) {
  if (rec.staleApproval) return decision('review', 'approval predates latest commit');
  if (rec.pendingChecks) return decision('skip', 'approved but checks still running');
  if (!rec.mergeClean) return classifyNotClean(rec, mine);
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

function decide(rec, context) {
  const { mine } = context;
  if (rec.isDraft) return classifyDraft(rec, context);
  if (isReleasePr(rec)) return decision('escalate-human', 'release PR: never auto-merged');
  // A PR on an icebox issue is held: the ticket must say the work is wanted before the PR moves.
  if ((rec.iceboxIssues ?? []).length > 0) {
    return decision('hold', `linked issue ${rec.iceboxIssues.join(', ')} is icebox; update the ticket to reflect the state before this PR moves`);
  }
  const blocked = classifyBlocked(rec, mine);
  if (blocked) return blocked;
  if (rec.reviewDecision === 'APPROVED') return classifyApproved(rec, mine);
  return classifyUnreviewed(rec, mine);
}

/**
 * Classify one normalized PR.
 * @param {object} rec the normalized record
 * @param {object} options
 * @param {{statusOf: (repo: string) => {status: string, reason: string}}} [options.scope] the PDS EN products; when
 *   given, a repository outside them is routed to `skip` (unless `includeIgnored`), and the record says `scope` and
 *   `writesAllowed`. A record classified without a scope carries neither field.
 * @param {boolean} [options.includeIgnored] classify out-of-scope repositories as usual, for reports; the record still
 *   says `writesAllowed: false`
 */
export function classify(rec, {
  me, meGitlab, staleDays, now, keepOpen = new Set(), scope, includeIgnored = false,
}) {
  const myLogin = rec.provider === 'gitlab' ? meGitlab : me;
  const mine = Boolean(myLogin) && rec.author.toLowerCase() === myLogin.toLowerCase();
  const idleDays = Math.floor((now - Date.parse(rec.updatedAt)) / DAY_MS);
  const ageDays = Math.floor((now - Date.parse(rec.createdAt)) / DAY_MS);
  const stale = idleDays >= staleDays;
  const onKeepOpenList = keepOpen.has(`${rec.repo}#${rec.number}`.toLowerCase());
  const placement = scope ? scope.statusOf(rec.repo) : null;
  const outOfScope = placement !== null && placement.status !== SCOPE.IN;
  const { route, reasons } = outOfScope && !includeIgnored
    ? decision('skip', placement.reason)
    : decide(rec, { mine, stale, idleDays, staleDays, keepOpen: onKeepOpenList });
  const scoped = placement === null ? {} : { scope: placement.status, writesAllowed: !outOfScope };
  // A PR the swarm reviews (route review or request-changes) gets a request for Copilot when Copilot has not reviewed its
  // current head and is not already requested. Never for a bot's PR, a draft, or a repository that is out of scope.
  const copilotRequestNeeded = rec.provider === 'github' && REVIEWED_ROUTES.has(route) && !rec.isDraft
    && !outOfScope && !isBotLogin(rec.author) && rec.copilotReviewedHead !== true && rec.copilotRequested !== true;
  return { ...rec, ...scoped, mine, idleDays, ageDays, stale, route, reasons, copilotRequestNeeded };
}

// ------------------------------------------------------------------ main

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const now = Date.now();
  const keepOpen = await loadKeepOpen(args.keepOpenFile);
  // Without the products file there is no way to know which repositories are ours, so the run stops.
  const scope = await loadScope(process.env, {
    file: args.productsFile ?? undefined, owners: new Set([args.owner, args.gitlabGroup].map((o) => o.toLowerCase())),
  });
  const opts = {
    me: args.me, meGitlab: args.meGitlab, staleDays: args.staleDays, now, keepOpen, scope, includeIgnored: args.includeIgnored,
  };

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
    if (err instanceof TriageArgumentError || err instanceof CliCommandError || err instanceof ScopeError) {
      console.error(err.message);
      process.exit(2);
    }
    console.error('Fatal error:', err);
    process.exit(1);
  }
}
