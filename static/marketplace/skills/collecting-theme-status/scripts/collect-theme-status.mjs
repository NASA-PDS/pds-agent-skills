#!/usr/bin/env node

/**
 * Release Theme Status Collector
 *
 * Collects every OPEN Release Theme issue of a GitHub Project (v2) in an
 * organization, plus everything needed to judge its schedule: start/target
 * dates (org issue fields), the recursive sub-issue tree, linked pull requests
 * (closing and merely referencing), project Status/Sprint, and prior
 * "📆 MM/YYYY status" comments. Read-only: only GraphQL queries are issued.
 *
 * Usage:
 *   node collect-theme-status.mjs <project-number> [output-file] [options]
 *
 * Options:
 *   --owner <org>          Organization owning the project (default: NASA-PDS)
 *   --today <YYYY-MM-DD>   Date used for schedule math (default: local date)
 *   --max-depth <n>        Max sub-issue recursion depth (default: 3)
 *   --help                 Show this help
 *
 * Output (default theme-status-<owner>-<project>-<YYYY-MM-DD>.json in cwd):
 *   { exportMetadata, themes: [ ... ] }
 *
 * Environment:
 *   GITHUB_TOKEN           Required (falls back to `gh auth token`). Needs read
 *                          access to the org project and its repositories.
 *
 * Security:
 *   - Token sourced from environment / gh CLI only (never hardcoded)
 *   - Token never logged or exposed in error messages
 *   - Read-only: GraphQL mutations are refused by the client
 */

import { writeFileSync } from 'fs';
import { execFileSync } from 'child_process';

const GRAPHQL_URL = 'https://api.github.com/graphql';
const PRIOR_STATUS_PREFIX = '📆';

class UsageError extends Error {}
class GitHubApiError extends Error {}

const USAGE = 'Usage: node collect-theme-status.mjs <project-number> [output-file] [--owner NASA-PDS] [--today YYYY-MM-DD] [--max-depth 3]';

const parseArgs = (argv) => {
  const parsed = { positional: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const flag = argv[i].slice(2);
      if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        parsed.flags[flag] = argv[i + 1];
        i++;
      } else {
        parsed.flags[flag] = true;
      }
    } else {
      parsed.positional.push(argv[i]);
    }
  }
  return parsed;
};

function localDate() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function resolveToken() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  try {
    const t = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (t) return t;
  } catch {
    // gh not installed or not authenticated; fall through to the error below
  }
  return null;
}

// ---------------------------------------------------------------------------
// Argument handling
// ---------------------------------------------------------------------------
const { positional, flags } = parseArgs(process.argv.slice(2));

if (flags.help || flags.h) {
  console.log(USAGE);
  process.exit(0);
}

function validateArgs() {
  if (positional.length === 0) throw new UsageError('Project number is required');
  const projectNumber = Number(positional[0]);
  if (!Number.isInteger(projectNumber) || projectNumber <= 0) {
    throw new UsageError(`Project number must be a positive integer, got "${positional[0]}"`);
  }
  const owner = typeof flags.owner === 'string' ? flags.owner : 'NASA-PDS';
  const today = typeof flags.today === 'string' ? flags.today : localDate();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(today) || Number.isNaN(Date.parse(today)) ||
      new Date(`${today}T00:00:00Z`).toISOString().slice(0, 10) !== today) {
    throw new UsageError(`--today must be YYYY-MM-DD, got "${today}"`);
  }
  const maxDepth = flags['max-depth'] === undefined ? 3 : Number(flags['max-depth']);
  if (!Number.isInteger(maxDepth) || maxDepth < 1) {
    throw new UsageError('--max-depth must be an integer >= 1');
  }
  const outputFile = positional[1] || `theme-status-${owner}-${projectNumber}-${today}.json`;
  return { projectNumber, owner, today, maxDepth, outputFile };
}

let CONFIG;
try {
  CONFIG = validateArgs();
} catch (err) {
  if (!(err instanceof UsageError)) throw err;
  console.error(`❌ Error: ${err.message}`);
  console.error(USAGE);
  process.exit(1);
}
const { projectNumber, owner, today, maxDepth, outputFile } = CONFIG;

const GITHUB_TOKEN = resolveToken();
if (!GITHUB_TOKEN) {
  console.error('❌ Error: GITHUB_TOKEN environment variable is required');
  console.error('   Set it with: export GITHUB_TOKEN=$(gh auth token)');
  process.exit(1);
}

const headers = {
  'Authorization': `Bearer ${GITHUB_TOKEN}`,
  'Content-Type': 'application/json',
  'Accept': 'application/vnd.github+json',
  'User-Agent': 'pds-theme-status-collector/1.0'
};

// ---------------------------------------------------------------------------
// HTTP / GraphQL
// ---------------------------------------------------------------------------
let apiCalls = 0;
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function fetchWithRetry(url, options = {}, retries = 4) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      apiCalls++;
      const response = await fetch(url, { ...options, headers });

      const isRateLimited = response.status === 429 ||
        (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0');
      if (isRateLimited) {
        const retryAfter = parseInt(response.headers.get('retry-after') || '60', 10);
        const resetTime = response.headers.get('x-ratelimit-reset');
        const waitMs = resetTime
          ? Math.max(0, parseInt(resetTime, 10) * 1000 - Date.now()) + 1000
          : retryAfter * 1000;
        console.error(`⏳ Rate limited. Waiting ${Math.ceil(waitMs / 1000)}s before retry...`);
        await sleep(waitMs);
        continue;
      }

      if (!response.ok) {
        const body = await response.text();
        throw new GitHubApiError(`HTTP ${response.status}: ${body.slice(0, 500)}`);
      }
      return response;
    } catch (err) {
      if (attempt === retries) throw err;
      const backoff = Math.pow(2, attempt) * 1000;
      console.error(`⚠️  Attempt ${attempt} failed: ${err.message}. Retrying in ${backoff / 1000}s...`);
      await sleep(backoff);
    }
  }
  throw new GitHubApiError('Retries exhausted');
}

const TOLERATED_ERROR_TYPES = new Set(['NOT_FOUND', 'FORBIDDEN']);

/** Run a read-only GraphQL query. Returns { data, partialErrors }. */
async function graphql(query, variables = {}) {
  if (/^\s*mutation\b/i.test(query)) {
    throw new GitHubApiError('Refusing to send a GraphQL mutation: this tool is read-only');
  }
  const response = await fetchWithRetry(GRAPHQL_URL, {
    method: 'POST',
    body: JSON.stringify({ query, variables })
  });
  const json = await response.json();
  const errors = json.errors || [];
  const fatal = errors.filter(e => !TOLERATED_ERROR_TYPES.has(e.type));
  if (fatal.length > 0 || !json.data) {
    throw new GitHubApiError(`GraphQL error: ${errors.map(e => e.message).join('; ')}`);
  }
  return { data: json.data, partialErrors: errors };
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------
const PROJECT_QUERY = `
query($owner: String!, $n: Int!, $cursor: String) {
  organization(login: $owner) {
    projectV2(number: $n) {
      title url
      items(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          content { ... on Issue { id number title state url repository { nameWithOwner } issueType { name } } }
          status: fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { name } }
          sprint: fieldValueByName(name: "Sprint") { ... on ProjectV2ItemFieldIterationValue { title startDate duration } }
        }
      }
    }
  }
}`;

const PR_FIELDS = `
  number url state isDraft mergeable reviewDecision updatedAt
  repository { nameWithOwner }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }`;

const SUB_ISSUE_FIELDS = `
  id number title state stateReason url updatedAt
  repository { nameWithOwner }
  assignees(first: 5) { nodes { login } }
  subIssuesSummary { total }
  closedByPullRequestsReferences(first: 20, includeClosedPrs: true) { pageInfo { hasNextPage } nodes { ${PR_FIELDS} } }
  projectItems(first: 10) {
    nodes {
      project { number }
      status: fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { name } }
      sprint: fieldValueByName(name: "Sprint") { ... on ProjectV2ItemFieldIterationValue { title } }
    }
  }`;

// Fetched separately: GitHub fails with an internal error when closing-PR and
// cross-reference PR selections are combined in one sub-issue query.
const REFERENCES_QUERY = `
query($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on Issue {
      id
      timelineItems(first: 30, itemTypes: [CROSS_REFERENCED_EVENT]) {
        nodes { ... on CrossReferencedEvent { source { ... on PullRequest { ${PR_FIELDS} } } } }
      }
    }
  }
}`;

const THEME_QUERY = `
query($id: ID!) {
  node(id: $id) {
    ... on Issue {
      assignees(first: 10) { nodes { login } }
      issueFieldValues(first: 20) {
        nodes {
          __typename
          ... on IssueFieldDateValue { field { ... on IssueFieldDate { name } } value }
          ... on IssueFieldSingleSelectValue { field { ... on IssueFieldSingleSelect { name } } name }
        }
      }
      subIssuesSummary { total completed percentCompleted }
    }
  }
}`;

// Every comment is read (oldest first) so an old status comment is never missed
const COMMENTS_QUERY = `
query($id: ID!, $cursor: String) {
  node(id: $id) {
    ... on Issue {
      comments(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes { author { login } createdAt body url }
      }
    }
  }
}`;

const SUB_ISSUES_QUERY = `
query($id: ID!, $cursor: String, $size: Int!) {
  node(id: $id) {
    ... on Issue {
      subIssues(first: $size, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes { ${SUB_ISSUE_FIELDS} }
      }
    }
  }
}`;

// ---------------------------------------------------------------------------
// Date helpers (calendar-day math in UTC to avoid DST skew)
// ---------------------------------------------------------------------------
const dayNumber = (isoDate) => Math.floor(Date.parse(isoDate.slice(0, 10)) / 86400000);
const daysBetween = (fromIso, toIso) => dayNumber(toIso) - dayNumber(fromIso);

// ---------------------------------------------------------------------------
// Collection
// ---------------------------------------------------------------------------
async function fetchProjectItems() {
  const items = [];
  let cursor = null;
  let meta = null;
  do {
    const { data } = await graphql(PROJECT_QUERY, { owner, n: projectNumber, cursor });
    const project = data.organization?.projectV2;
    if (!project) {
      throw new GitHubApiError(`Project ${projectNumber} not found in organization ${owner} (or no access)`);
    }
    meta = { title: project.title, url: project.url };
    items.push(...project.items.nodes);
    const { hasNextPage, endCursor } = project.items.pageInfo;
    cursor = hasNextPage ? endCursor : null;
    process.stdout.write(`\r   Project items fetched: ${items.length}`);
    if (cursor) await sleep(200);
  } while (cursor);
  process.stdout.write('\n');
  return { items, ...meta };
}

function normalizePr(pr, relation) {
  const checks = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? null;
  return {
    number: pr.number,
    repo: pr.repository.nameWithOwner,
    url: pr.url,
    state: pr.state,
    isDraft: pr.isDraft,
    reviewDecision: pr.reviewDecision ?? null,
    mergeable: pr.mergeable ?? null,
    checks,
    updatedAt: pr.updatedAt,
    daysSinceUpdate: daysBetween(pr.updatedAt, today),
    relation
  };
}

function normalizeSubIssue(node, depth, parentNumber) {
  if (!node) {
    // Null node: the repository is not visible to this token
    return { number: null, repo: null, title: null, url: null, state: null, stateReason: null,
      assignees: [], updatedAt: null, daysSinceUpdate: null, projectStatus: null, sprint: null,
      depth, parentNumber, inaccessible: true, linkedPullRequests: [], _children: 0, _closing: false, _id: null };
  }
  const closing = (node.closedByPullRequestsReferences?.nodes || []).filter(Boolean)
    .map(pr => normalizePr(pr, 'closes'));
  const closingTruncated = node.closedByPullRequestsReferences?.pageInfo?.hasNextPage === true;
  const onBoard = (node.projectItems?.nodes || []).find(pi => pi?.project?.number === projectNumber);
  return {
    number: node.number,
    repo: node.repository.nameWithOwner,
    title: node.title,
    url: node.url,
    state: node.state,
    stateReason: node.stateReason ?? null,
    assignees: (node.assignees?.nodes || []).map(a => a.login),
    updatedAt: node.updatedAt,
    daysSinceUpdate: daysBetween(node.updatedAt, today),
    projectStatus: onBoard?.status?.name ?? null,
    sprint: onBoard?.sprint?.title ?? null,
    depth,
    parentNumber,
    linkedPullRequests: closing,
    linkedPullRequestsTruncated: closingTruncated,
    _children: node.subIssuesSummary?.total ?? 0,
    _closing: node.state === 'OPEN',
    _id: node.id
  };
}

/** Add open PRs that merely reference each open sub-issue (relation "references"). */
async function attachReferencingPrs(subs) {
  const pending = subs.filter(s => !s._refsDone);
  for (let i = 0; i < pending.length; i += 25) {
    const chunk = pending.slice(i, i + 25);
    const { data } = await graphql(REFERENCES_QUERY, { ids: chunk.map(s => s._id) });
    const byId = new Map((data.nodes || []).filter(Boolean).map(n => [n.id, n]));
    for (const sub of chunk) {
      sub._refsDone = true;
      const seen = new Set(sub.linkedPullRequests.map(p => `${p.repo}#${p.number}`));
      for (const ev of byId.get(sub._id)?.timelineItems?.nodes || []) {
        const pr = ev?.source;
        if (!pr || !pr.number || pr.state !== 'OPEN') continue;
        const key = `${pr.repository.nameWithOwner}#${pr.number}`;
        if (seen.has(key)) continue;
        seen.add(key);
        sub.linkedPullRequests.push(normalizePr(pr, 'references'));
      }
    }
  }
}

/** Fetch all sub-issues (paginated) of an issue node id, recursing to maxDepth. */
async function fetchSubIssueTree(parentId, parentNumber, depth, out) {
  let cursor = null;
  const direct = [];
  do {
    let result = null;
    // Large pages can hit GitHub's internal query cost limits; shrink page size on failure
    for (const size of [50, 20, 8, 3]) {
      try {
        result = await graphql(SUB_ISSUES_QUERY, { id: parentId, cursor, size });
        break;
      } catch (err) {
        if (!(err instanceof GitHubApiError) || size === 3) throw err;
        console.error(`\n⚠️  Sub-issue query failed at page size ${size} (${err.message.slice(0, 80)}); retrying smaller`);
      }
    }
    const { data } = result;
    const conn = data.node?.subIssues;
    if (!conn) {
      // Tolerated NOT_FOUND/FORBIDDEN: the children exist (the summary said so) but cannot be read
      (out.unreadableParents ||= []).push(parentNumber);
      break;
    }
    for (const n of conn.nodes) {
      direct.push(normalizeSubIssue(n, depth, parentNumber));
    }
    await attachReferencingPrs(direct.filter(d => d._closing && d._id));
    cursor = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
    await sleep(150);
  } while (cursor);

  for (const sub of direct) {
    out.push(sub);
    if (sub._children > 0 && depth < maxDepth && sub._id) {
      await fetchSubIssueTree(sub._id, sub.number, depth + 1, out);
    }
  }
}

function summarizeLeaves(subIssues, unreadableParents = []) {
  const hasKids = new Set(subIssues.filter(s => s.parentNumber !== null).map(s => `${s.repo}|${s.parentNumber}`));
  // A branch cut off at maxDepth (or whose children could not be read) has unknown work below it
  const isTruncated = s => s._children > 0 && !hasKids.has(`${s.repo}|${s.number}`);
  const leaves = subIssues.filter(s => s._children === 0 || isTruncated(s));
  const truncated = leaves.filter(isTruncated);
  const total = leaves.length;
  // Truncated parents and inaccessible items are unknown, never complete
  const completed = leaves.filter(s => s.state === 'CLOSED' && !isTruncated(s)).length;
  const closedNotPlanned = leaves.filter(s => s.state === 'CLOSED' && s.stateReason === 'NOT_PLANNED' && !isTruncated(s)).length;
  const open = leaves.filter(s => s.state === 'OPEN' && !isTruncated(s)).length;
  const unknown = total - completed - open;
  return {
    total, completed, open, closedNotPlanned, unknown,
    truncatedBranches: truncated.length + unreadableParents.length,
    inaccessible: subIssues.filter(s => s.inaccessible).length,
    percentCompleted: total === 0 ? 0 : Math.round((completed / total) * 100)
  };
}

/** Fetch every comment of an issue (paginated) and keep the "📆" status comments. */
async function fetchPriorStatusComments(issueId) {
  const found = [];
  let cursor = null;
  do {
    const { data } = await graphql(COMMENTS_QUERY, { id: issueId, cursor });
    const conn = data.node?.comments;
    if (!conn) break;
    for (const cm of conn.nodes || []) {
      if (cm && typeof cm.body === 'string' && cm.body.trim().startsWith(PRIOR_STATUS_PREFIX)) {
        found.push({ author: cm.author?.login ?? null, createdAt: cm.createdAt, url: cm.url, body: cm.body });
      }
    }
    cursor = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (cursor);
  return found;
}

async function collectTheme(item, projectStatus, sprintTitle) {
  const c = item.content;
  const { data } = await graphql(THEME_QUERY, { id: c.id });
  const issue = data.node;

  let startDate = null, targetDate = null, workArea = null, product = null;
  for (const v of issue.issueFieldValues?.nodes || []) {
    const name = v?.field?.name;
    if (v.__typename === 'IssueFieldDateValue') {
      if (name === 'Start date') startDate = v.value ? v.value.slice(0, 10) : null;
      if (name === 'Target date') targetDate = v.value ? v.value.slice(0, 10) : null;
    } else if (v.__typename === 'IssueFieldSingleSelectValue') {
      if (name === 'Work Area') workArea = v.name ?? null;
      if (name === 'Product') product = v.name ?? null;
    }
  }

  const subIssuesRaw = [];
  if ((issue.subIssuesSummary?.total ?? 0) > 0) {
    await fetchSubIssueTree(c.id, c.number, 1, subIssuesRaw);
  }
  const summary = summarizeLeaves(subIssuesRaw, subIssuesRaw.unreadableParents || []);
  const subIssues = subIssuesRaw.map(({ _children, _closing, _refsDone, _id, ...rest }) => rest);

  const priorStatusComments = await fetchPriorStatusComments(c.id);

  const bucket = !startDate ? 'missing-start-date' : (startDate < today ? 'in-scope' : 'not-started');
  const daysSinceStart = startDate ? daysBetween(startDate, today) : null;
  const daysToTarget = targetDate ? daysBetween(today, targetDate) : null;

  const flags = [];
  if (!targetDate) flags.push('no-target-date');
  if (summary.total === 0 && (issue.subIssuesSummary?.total ?? 0) === 0) flags.push('no-subissues');
  if (summary.unknown > 0 || summary.truncatedBranches > 0) flags.push('incomplete-subissue-data');
  if (subIssues.some(s => s.linkedPullRequestsTruncated)) flags.push('linked-prs-truncated');
  if (targetDate && targetDate < today) flags.push('overdue');
  const month = today.slice(0, 7);
  if (priorStatusComments.some(cm => cm.createdAt.slice(0, 7) === month)) flags.push('prior-status-this-month');

  return {
    number: c.number,
    repo: c.repository.nameWithOwner,
    title: c.title,
    url: c.url,
    assignees: (issue.assignees?.nodes || []).map(a => a.login),
    startDate, targetDate, workArea, product,
    projectStatus: projectStatus ?? null,
    sprint: sprintTitle ?? null,
    bucket,
    flags,
    daysSinceStart,
    daysToTarget,
    subIssueSummary: summary,
    githubSummary: {
      total: issue.subIssuesSummary?.total ?? 0,
      completed: issue.subIssuesSummary?.completed ?? 0,
      percentCompleted: issue.subIssuesSummary?.percentCompleted ?? 0
    },
    subIssues,
    priorStatusComments
  };
}

const BUCKET_ORDER = { 'in-scope': 0, 'not-started': 1, 'missing-start-date': 2 };

function sortThemes(themes) {
  themes.sort((a, b) => {
    if (BUCKET_ORDER[a.bucket] !== BUCKET_ORDER[b.bucket]) return BUCKET_ORDER[a.bucket] - BUCKET_ORDER[b.bucket];
    const da = a.daysToTarget ?? Infinity;
    const db = b.daysToTarget ?? Infinity;
    if (da !== db) return da - db; // most overdue (most negative) first, no target last
    return a.number - b.number;
  });
}

async function main() {
  const startedAt = Date.now();
  console.log('\n🔍 Release Theme Status Collector');
  console.log(`   Owner: ${owner}  Project: ${projectNumber}  Today: ${today}  Max depth: ${maxDepth}\n`);

  const { items, title, url } = await fetchProjectItems();
  console.log(`   Project: ${title}`);

  const themeItems = items.filter(i =>
    i.content && i.content.issueType?.name === 'Theme' && i.content.state === 'OPEN');
  console.log(`   Open themes: ${themeItems.length}\n`);

  const themes = [];
  for (let i = 0; i < themeItems.length; i++) {
    const item = themeItems[i];
    process.stdout.write(`  [${i + 1}/${themeItems.length}] ${item.content.repository.nameWithOwner}#${item.content.number}... `);
    const theme = await collectTheme(item, item.status?.name, item.sprint?.title);
    process.stdout.write(`${theme.subIssueSummary.completed}/${theme.subIssueSummary.total} done\n`);
    themes.push(theme);
    await sleep(200);
  }
  sortThemes(themes);

  const count = (b) => themes.filter(t => t.bucket === b).length;
  const output = {
    exportMetadata: {
      project: { owner, number: projectNumber, title, url },
      today,
      generatedAt: new Date().toISOString(),
      counts: {
        projectItems: items.length,
        themesOpen: themes.length,
        inScope: count('in-scope'),
        notStarted: count('not-started'),
        missingStartDate: count('missing-start-date'),
        noSubIssues: themes.filter(t => t.flags.includes('no-subissues')).length
      }
    },
    themes
  };
  writeFileSync(outputFile, JSON.stringify(output, null, 2));

  const overdue = themes.filter(t => t.flags.includes('overdue'));
  const allDone = themes.filter(t => t.subIssueSummary.total > 0 && t.subIssueSummary.open === 0 && t.subIssueSummary.unknown === 0);
  console.log('\n✅ Collection complete!');
  console.log(`   Output: ${outputFile}`);
  console.log(`   Open themes: ${themes.length} (in-scope ${output.exportMetadata.counts.inScope}, not-started ${output.exportMetadata.counts.notStarted}, missing-start-date ${output.exportMetadata.counts.missingStartDate})`);
  console.log(`   Overdue: ${overdue.length}`);
  console.log(`   All sub-issues done: ${allDone.length}`);
  console.log(`   API calls: ${apiCalls}, elapsed: ${Math.round((Date.now() - startedAt) / 1000)}s`);
}

main().catch(err => {
  console.error('\n❌ Fatal error:', err);
  process.exit(1);
});
