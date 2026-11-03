#!/usr/bin/env node

/**
 * Dependabot Tracker Checker
 *
 * Compares Dependabot alerts with the issues already filed in the outlaw-tracker repository,
 * so triage links to existing tracking instead of creating duplicates.
 *
 * Usage:
 *   node check-tracked-issues.mjs <alerts.json> [output.json] [options]
 *
 * Options:
 *   --tracker <owner/repo>   Tracker repository (default: NASA-PDS/outlaw-tracker)
 *
 * Environment:
 *   GITHUB_TOKEN             Required. Needs repo scope with read access to the tracker repository.
 *
 * Output: a copy of the input where every alert has an `outlawTracker` object, and a top-level
 * `trackerCheck` summary.
 *
 * Alert status:
 *   tracked         an open tracker issue matches (exact, high or medium confidence)
 *   tracked-closed  matching issues exist but are all closed: the alert is still open, so the
 *                   earlier fix may be incomplete or the problem may have recurred
 *   possible        only weak matches (package named in an issue body, or the same CVE for another repo)
 *   none            nothing found
 *
 * Match confidence:
 *   exact   the issue body links to this alert's Dependabot URL
 *   high    the issue names the alert's CVE or GHSA id and the alert's repository
 *   medium  the issue title names the alert's package and the alert's repository
 *   low     package named only in the body, or the CVE/GHSA id appears for a different repository
 *
 * Repository names in issue titles are not consistent (for example "wds" for wds-react-legacy), so a
 * repository also matches by shorter prefixes of its name, unless that prefix is another repository
 * in the export.
 */

import { readFileSync, writeFileSync } from 'fs';

const GITHUB_API = 'https://api.github.com';
const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
const DEFAULT_TRACKER = 'NASA-PDS/outlaw-tracker';
const MAX_MATCHES = 5;
const REPO_HEADER_CHARS = 600;
const CONFIDENCE_RANK = { exact: 0, high: 1, medium: 2, low: 3 };

class GitHubApiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'GitHubApiError';
    this.status = status;
  }
}

class InputFileError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InputFileError';
  }
}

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

const { positional, flags } = parseArgs(process.argv.slice(2));
const inputFile = positional[0];
if (!inputFile) {
  console.error('❌ Error: input alerts JSON file is required');
  console.error('Usage: node check-tracked-issues.mjs <alerts.json> [output.json] [--tracker <owner/repo>]');
  process.exit(1);
}
const outputFile = positional[1] || inputFile.replace(/\.json$/, '') + '-tracked.json';
const tracker = typeof flags.tracker === 'string' ? flags.tracker : DEFAULT_TRACKER;

if (!GITHUB_TOKEN) {
  console.error('❌ Error: GITHUB_TOKEN environment variable is required');
  console.error('   Set it with: export GITHUB_TOKEN=$(gh auth token)');
  process.exit(1);
}

const headers = {
  'Authorization': `Bearer ${GITHUB_TOKEN}`,
  'Accept': 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'pds-dependabot-tracker-checker/1.0'
};

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function request(url, retries = 3) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    let response;
    try {
      response = await fetch(url, { headers });
    } catch (err) {
      // fetch throws TypeError on network failure
      if (!(err instanceof TypeError) || attempt === retries) throw err;
      await sleep(Math.pow(2, attempt) * 1000);
      continue;
    }

    const isRateLimited = response.status === 429 ||
      (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0');
    if (isRateLimited) {
      const resetTime = response.headers.get('x-ratelimit-reset');
      const waitMs = resetTime
        ? Math.max(0, parseInt(resetTime, 10) * 1000 - Date.now()) + 1000
        : parseInt(response.headers.get('retry-after') || '60', 10) * 1000;
      console.error(`⏳ Rate limited. Waiting ${Math.ceil(waitMs / 1000)}s before retry...`);
      await sleep(waitMs);
      continue;
    }

    if (response.status >= 500 && attempt < retries) {
      await sleep(Math.pow(2, attempt) * 1000);
      continue;
    }

    if (!response.ok) {
      const body = await response.text();
      throw new GitHubApiError(`HTTP ${response.status}: ${body.slice(0, 300)}`, response.status);
    }
    return response;
  }
  throw new GitHubApiError('Retries exhausted', 0);
}

async function fetchTrackerIssues() {
  const issues = [];
  let url = `${GITHUB_API}/repos/${tracker}/issues?state=all&per_page=100`;
  while (url) {
    const response = await request(url);
    const page = await response.json();
    // The issues endpoint also returns pull requests
    issues.push(...page.filter(issue => !issue.pull_request));
    const next = (response.headers.get('link') || '').match(/<([^>]+)>;\s*rel="next"/);
    url = next ? next[1] : null;
    if (url) await sleep(200);
  }
  return issues.map(issue => ({
    number: issue.number,
    url: issue.html_url,
    state: issue.state === 'open' ? 'OPEN' : 'CLOSED',
    title: issue.title,
    body: issue.body ?? '',
    closedAt: issue.closed_at,
    createdAt: issue.created_at,
    titleLower: issue.title.toLowerCase(),
    textLower: `${issue.title}\n${issue.body ?? ''}`.toLowerCase(),
    headerLower: `${issue.title}\n${(issue.body ?? '').slice(0, REPO_HEADER_CHARS)}`.toLowerCase(),
    ids: new Set(
      [...`${issue.title}\n${issue.body ?? ''}`.matchAll(/\b(?:CVE-\d{4}-\d{4,}|GHSA(?:-[a-z0-9]{4}){3})\b/gi)]
        .map(m => m[0].toLowerCase())
    ),
    mentionsDependabot: /dependabot/i.test(issue.body ?? '')
  }));
}

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// A name only counts when it is not part of a longer name ("registry" must not match "registry-api").
const containsName = (haystackLower, name) =>
  new RegExp(`(?<![\\w.-])${escapeRegex(name)}(?![\\w-])`).test(haystackLower);

function repoAliases(repoName, knownRepos) {
  const aliases = [repoName];
  const parts = repoName.split('-');
  for (let n = parts.length - 1; n >= 1; n--) {
    const alias = parts.slice(0, n).join('-');
    if (alias.length >= 3 && !knownRepos.has(alias)) aliases.push(alias);
  }
  return aliases;
}

function packageTerms(pkg) {
  const lower = pkg.toLowerCase();
  const terms = new Set([lower, lower.split(':').pop(), lower.replace(/^@[^/]+\//, '').split(':').pop()]);
  return [...terms].filter(term => term.length >= 2);
}

function matchIssue(alert, issue, aliases, terms) {
  const repoHit = aliases.some(alias => containsName(issue.headerLower, alias));
  const alertUrlPattern = new RegExp(
    `${escapeRegex(alert.repository.toLowerCase())}/security/dependabot/${alert.alertNumber}(?!\\d)`
  );
  const alertIds = [alert.advisory.cveId, alert.advisory.ghsaId].filter(Boolean).map(id => id.toLowerCase());
  const idHit = alertIds.some(id => issue.ids.has(id));
  const pkgInTitle = terms.some(term => containsName(issue.titleLower, term));
  const pkgInBody = terms.some(term => term.length >= 4 && containsName(issue.textLower, term));

  let confidence = null;
  const matchedBy = [];
  if (alertUrlPattern.test(issue.body.toLowerCase())) {
    confidence = 'exact';
    matchedBy.push('alert-url');
  }
  if (idHit && repoHit) {
    confidence ??= 'high';
    matchedBy.push('id');
  }
  if (pkgInTitle && repoHit) {
    confidence ??= 'medium';
    matchedBy.push('package-in-title');
  }
  if (!confidence && idHit) {
    confidence = 'low';
    matchedBy.push('id-other-repo');
  }
  if (!confidence && pkgInBody && repoHit) {
    confidence = 'low';
    matchedBy.push('package-in-body');
  }
  return confidence ? { confidence, matchedBy } : null;
}

function describe(status, matches) {
  if (status === 'none') return 'Not tracked in outlaw-tracker';
  const top = matches[0];
  const ref = `outlaw-tracker#${top.number} (${top.state.toLowerCase()}${top.closedAt ? ' ' + top.closedAt.slice(0, 10) : ''}): ${top.title}`;
  // Matched on the package name alone and filed before this alert existed: the issue may not cover this CVE.
  const caveat = top.predatesAlert && !top.matchedBy.some(by => by === 'alert-url' || by === 'id')
    ? `; opened ${top.createdAt.slice(0, 10)}, before this alert was created, so verify it covers this CVE`
    : '';
  if (status === 'tracked') return `Tracked in ${ref}${caveat}`;
  if (status === 'tracked-closed') {
    return `Previously tracked in ${ref}${caveat}; the alert is still open, so the earlier fix may be incomplete or the problem has recurred`;
  }
  return `Possibly related: ${ref}`;
}

async function main() {
  console.log('\n🔍 Dependabot Tracker Checker');
  console.log(`   Input: ${inputFile}`);
  console.log(`   Tracker: ${tracker}`);

  let data;
  try {
    data = JSON.parse(readFileSync(inputFile, 'utf8'));
  } catch (err) {
    if (err instanceof SyntaxError || err.code === 'ENOENT') {
      throw new InputFileError(`Cannot read ${inputFile}: ${err.message}`);
    }
    throw err;
  }
  if (!Array.isArray(data.alerts)) {
    throw new InputFileError(`${inputFile} has no "alerts" array - is it a fetch-dependabot-alerts export?`);
  }

  let issues;
  try {
    issues = await fetchTrackerIssues();
  } catch (err) {
    if (err instanceof GitHubApiError && (err.status === 403 || err.status === 404)) {
      throw new GitHubApiError(`Cannot read issues in ${tracker} (${err.message}). Check that GITHUB_TOKEN has access to it.`, err.status);
    }
    throw err;
  }
  console.log(`   Read ${issues.length} issues (${issues.filter(i => i.state === 'OPEN').length} open)\n`);

  const knownRepos = new Set(data.alerts.map(a => a.repository.split('/').pop().toLowerCase()));
  const matchedIssueNumbers = new Set();

  for (const alert of data.alerts) {
    const repoName = alert.repository.split('/').pop().toLowerCase();
    const aliases = repoAliases(repoName, knownRepos);
    const terms = packageTerms(alert.dependency.package);

    const matches = [];
    for (const issue of issues) {
      const found = matchIssue(alert, issue, aliases, terms);
      if (found) {
        matches.push({
          number: issue.number,
          url: issue.url,
          state: issue.state,
          title: issue.title,
          closedAt: issue.closedAt,
          createdAt: issue.createdAt,
          predatesAlert: Boolean(alert.createdAt) && issue.createdAt < alert.createdAt,
          confidence: found.confidence,
          matchedBy: found.matchedBy
        });
      }
    }
    matches.sort((a, b) =>
      CONFIDENCE_RANK[a.confidence] - CONFIDENCE_RANK[b.confidence] ||
      (a.state === b.state ? 0 : a.state === 'OPEN' ? -1 : 1) ||
      b.number - a.number
    );

    const strong = matches.filter(m => m.confidence !== 'low');
    let status = 'none';
    if (strong.some(m => m.state === 'OPEN')) status = 'tracked';
    else if (strong.length > 0) status = 'tracked-closed';
    else if (matches.length > 0) status = 'possible';

    for (const match of strong) matchedIssueNumbers.add(match.number);
    const kept = matches.slice(0, MAX_MATCHES);
    alert.outlawTracker = { status, matches: kept, summary: describe(status, kept) };
  }

  // Open issues about vulnerabilities that no open alert points to: candidates to close or update.
  const openIssuesWithNoMatchingAlert = issues
    .filter(issue => issue.state === 'OPEN' && (issue.ids.size > 0 || issue.mentionsDependabot))
    .filter(issue => !matchedIssueNumbers.has(issue.number))
    .map(issue => ({ number: issue.number, url: issue.url, title: issue.title }));

  const byStatus = data.alerts.reduce((acc, a) => {
    acc[a.outlawTracker.status] = (acc[a.outlawTracker.status] || 0) + 1;
    return acc;
  }, {});
  data.trackerCheck = {
    checkedAt: new Date().toISOString(),
    tracker,
    issuesRead: issues.length,
    byStatus,
    openIssuesWithNoMatchingAlert
  };

  writeFileSync(outputFile, JSON.stringify(data, null, 2));

  console.log('✅ Tracker check complete!');
  console.log(`   Output: ${outputFile}`);
  console.log('   Alerts by tracker status:');
  for (const [status, count] of Object.entries(byStatus)) console.log(`     ${status}: ${count}`);
  console.log(`   Open tracker issues with no matching open alert: ${openIssuesWithNoMatchingAlert.length}`);
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
