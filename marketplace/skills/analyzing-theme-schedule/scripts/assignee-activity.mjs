#!/usr/bin/env node
/**
 * assignee-activity.mjs - What did each theme assignee close recently?
 *
 * Why: a theme often slips because its assignee was pulled onto something else,
 * most often a high-severity bug or a security item. This finds issues each
 * assignee closed since a theme's Start date so a reviewer can see possible
 * diversions of attention.
 *
 * Usage:
 *   node assignee-activity.mjs <collector.json> [output-file] [--org NASA-PDS] [--themes <repo#n,repo#n>]
 *
 * Options:
 *   --org     Organization to search (default NASA-PDS)
 *   --themes  Comma-separated list like NASA-PDS/registry#607,NASA-PDS/nucleus#231.
 *             Default: every theme in the in-scope bucket.
 *
 * Output: JSON { generatedAt, themes: { "<repo>#<n>": { startDate, people: { "<login>": [ item ] } } } }
 *   item = { title, url, repo, closedAt, labels, issueType, highSeverity, reason }
 *   highSeverity is true for labels s.critical, s.high, security, vulnerability, or any issue in outlaw-tracker.
 *
 * Environment: GITHUB_TOKEN (or `gh auth token`). Read-only: sends search queries only.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const HIGH_LABELS = new Set(['s.critical', 's.high', 'security', 'vulnerability']);

class ActivityError extends Error {}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) flags[a.slice(2)] = true;
      else { flags[a.slice(2)] = next; i++; }
    } else positional.push(a);
  }
  return { positional, flags };
}

function getToken() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  try {
    return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    throw new ActivityError('GITHUB_TOKEN is required. Try: export GITHUB_TOKEN=$(gh auth token)');
  }
}

async function graphql(token, query, variables) {
  if (/^\s*mutation\b/i.test(query)) throw new ActivityError('Refusing to send a mutation: this tool is read-only');
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await fetch('https://api.github.com/graphql', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'pds-agent-skills-assignee-activity' },
      body: JSON.stringify({ query, variables }),
    });
    if (res.status >= 500 || res.status === 429) {
      await new Promise((r) => setTimeout(r, 1000 * attempt));
      continue;
    }
    const json = await res.json();
    if (json.errors && !json.data) throw new ActivityError(json.errors.map((e) => e.message).join('; '));
    return json.data;
  }
  throw new ActivityError('GitHub API unavailable after 3 attempts');
}

const MAX_PAGES = 10; // 500 closed issues per assignee; beyond that the result is flagged truncated

const SEARCH = `query($q:String!, $cursor:String){ search(query:$q, type:ISSUE, first:50, after:$cursor){ pageInfo{ hasNextPage endCursor } nodes{ ... on Issue {
  title url closedAt stateReason repository{nameWithOwner} labels(first:15){nodes{name}} issueType{name} } } } }`;

function classify(node) {
  const labels = (node.labels?.nodes ?? []).map((l) => l.name);
  const repo = node.repository?.nameWithOwner ?? '';
  const reasons = [];
  for (const l of labels) if (HIGH_LABELS.has(l)) reasons.push(`label ${l}`);
  if (repo.endsWith('/outlaw-tracker')) reasons.push('outlaw-tracker issue');
  return {
    title: node.title,
    url: node.url,
    repo,
    closedAt: node.closedAt,
    stateReason: node.stateReason,
    labels,
    issueType: node.issueType?.name ?? null,
    highSeverity: reasons.length > 0,
    reason: reasons.join(', ') || null,
  };
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  if (positional.length < 1) throw new ActivityError('Usage: node assignee-activity.mjs <collector.json> [output-file] [--org NASA-PDS] [--themes repo#n,...]');
  const org = typeof flags.org === 'string' ? flags.org : 'NASA-PDS';
  const data = JSON.parse(readFileSync(positional[0], 'utf8'));
  if (!Array.isArray(data.themes)) throw new ActivityError('collector JSON has no themes array');

  const wanted = typeof flags.themes === 'string' ? new Set(flags.themes.split(',').map((s) => s.trim())) : null;
  const themes = data.themes.filter((t) => (wanted ? wanted.has(`${t.repo}#${t.number}`) : t.bucket === 'in-scope'));
  const token = getToken();
  const result = {};
  const cache = new Map();

  for (const theme of themes) {
    const key = `${theme.repo}#${theme.number}`;
    const since = theme.startDate ?? '2026-09-01';
    const people = new Set(theme.assignees ?? []);
    for (const s of theme.subIssues ?? []) if (s.state === 'OPEN') for (const a of s.assignees ?? []) people.add(a);
    const entry = { startDate: theme.startDate ?? null, people: {} };
    for (const login of people) {
      const cacheKey = `${login}|${since}`;
      if (!cache.has(cacheKey)) {
        const q = `org:${org} assignee:${login} is:issue is:closed closed:>=${since} sort:updated-desc`;
        const items = [];
        let cursor = null;
        let truncated = false;
        for (let page = 1; ; page++) {
          const out = await graphql(token, SEARCH, { q, cursor });
          items.push(...(out.search.nodes ?? []).filter((n) => n && n.url).map(classify));
          if (!out.search.pageInfo?.hasNextPage) break;
          if (page >= MAX_PAGES) { truncated = true; break; }
          cursor = out.search.pageInfo.endCursor;
          await new Promise((r) => setTimeout(r, 200));
        }
        if (truncated) console.error(`Warning: ${login} has more than ${MAX_PAGES * 50} closed issues since ${since}; list truncated`);
        cache.set(cacheKey, items);
        await new Promise((r) => setTimeout(r, 200));
      }
      entry.people[login] = cache.get(cacheKey);
    }
    result[key] = entry;
  }

  const output = { generatedAt: new Date().toISOString(), org, themes: result };
  const outPath = positional[1] ?? `assignee-activity-${new Date().toISOString().slice(0, 10)}.json`;
  writeFileSync(outPath, `${JSON.stringify(output, null, 2)}\n`);
  const high = Object.values(result).flatMap((t) => Object.values(t.people).flat()).filter((i) => i.highSeverity).length;
  console.log(`Wrote ${outPath} (${themes.length} themes, ${high} high-severity closures found)`);
}

main().catch((err) => {
  if (err instanceof ActivityError) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
  console.error('Fatal error:', err);
  process.exit(1);
});
