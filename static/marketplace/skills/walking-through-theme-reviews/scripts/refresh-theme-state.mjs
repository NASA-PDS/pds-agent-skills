#!/usr/bin/env node
/**
 * refresh-theme-state.mjs - Live state of themes, compared with the collector snapshot.
 *
 * The collector snapshot can go stale while a review is under way (someone closes a
 * theme, posts a status comment, or moves a Target date). Run this before presenting
 * a theme to the user.
 *
 * Usage:
 *   node refresh-theme-state.mjs <collector.json> [--themes NASA-PDS/repo#1,NASA-PDS/repo#2] [--verdicts <dir>]
 *
 * Options:
 *   --themes    Themes to refresh (default: every theme in the in-scope bucket)
 *   --verdicts  Directory of per-theme verdict files; when given, refresh exactly those themes
 *
 * Output: JSON array on stdout, one entry per theme:
 *   { theme, url, state, closedAt, startDate, targetDate, openSubIssues, totalSubIssues,
 *     lastStatusComment: {createdAt, body, url} | null, changes: [ "..." ] }
 *   `changes` lists differences from the snapshot (closed, target date moved, new status comment,
 *   sub-issue counts changed). An empty list means the snapshot is still accurate.
 *
 * Environment: GITHUB_TOKEN (or `gh auth token`). Read-only: sends queries only.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

class RefreshError extends Error {}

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
    throw new RefreshError('GITHUB_TOKEN is required. Try: export GITHUB_TOKEN=$(gh auth token)');
  }
}

async function graphql(token, query, variables = {}) {
  if (/^\s*mutation\b/i.test(query)) throw new RefreshError('Refusing to send a mutation: this tool is read-only');
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'pds-agent-skills-refresh-theme-state' },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json();
  if (!json.data) throw new RefreshError((json.errors ?? []).map((e) => e.message).join('; ') || `HTTP ${res.status}`);
  return json.data;
}

const FIELDS = `id state closedAt updatedAt url
  issueFieldValues(first:20){ nodes{ ... on IssueFieldDateValue{ field{ ... on IssueFieldDate{ name } } value } } }
  subIssuesSummary{ total completed }
  comments(last:50){ pageInfo{ hasPreviousPage startCursor } nodes{ createdAt body url } }`;

const OLDER_COMMENTS = `query($id:ID!, $before:String){ node(id:$id){ ... on Issue {
  comments(last:100, before:$before){ pageInfo{ hasPreviousPage startCursor } nodes{ createdAt body url } } } } }`;

const isStatus = (c) => c && typeof c.body === 'string' && c.body.trim().startsWith('📆');

/** Latest "📆" status comment: newest page first, paging back only while none has been found. */
async function latestStatusComment(token, issue) {
  let nodes = issue.comments?.nodes ?? [];
  let page = issue.comments?.pageInfo;
  for (;;) {
    const found = nodes.filter(isStatus).at(-1);
    if (found) return found;
    if (!page?.hasPreviousPage) return null;
    const data = await graphql(token, OLDER_COMMENTS, { id: issue.id, before: page.startCursor });
    const conn = data.node?.comments;
    if (!conn) return null;
    nodes = conn.nodes ?? [];
    page = conn.pageInfo;
  }
}

function parseRef(ref) {
  const m = /^([^/]+)\/([^#]+)#(\d+)$/.exec(ref);
  if (!m) throw new RefreshError(`Bad theme reference: ${ref}`);
  return { owner: m[1], repo: m[2], number: Number(m[3]) };
}

function dateField(issue, name) {
  const node = (issue.issueFieldValues?.nodes ?? []).find((n) => n?.field?.name === name);
  return node?.value ?? null;
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  if (positional.length < 1) throw new RefreshError('Usage: node refresh-theme-state.mjs <collector.json> [--themes repo#n,...] [--verdicts dir]');
  const snapshot = JSON.parse(readFileSync(positional[0], 'utf8'));
  const byRef = new Map((snapshot.themes ?? []).map((t) => [`${t.repo}#${t.number}`, t]));

  let refs;
  if (typeof flags.themes === 'string') refs = flags.themes.split(',').map((s) => s.trim());
  else if (typeof flags.verdicts === 'string') {
    refs = readdirSync(flags.verdicts).filter((f) => f.endsWith('.json')).map((f) => {
      const v = JSON.parse(readFileSync(join(flags.verdicts, f), 'utf8'));
      return `${v.theme.repo}#${v.theme.number}`;
    });
  } else refs = (snapshot.themes ?? []).filter((t) => t.bucket === 'in-scope').map((t) => `${t.repo}#${t.number}`);

  const token = getToken();
  const out = [];
  for (let i = 0; i < refs.length; i += 15) {
    const chunk = refs.slice(i, i + 15);
    const body = chunk.map((ref, j) => {
      const { owner, repo, number } = parseRef(ref);
      return `r${j}: repository(owner:"${owner}", name:"${repo}"){ issue(number:${number}){ ${FIELDS} } }`;
    }).join('\n');
    const data = await graphql(token, `query{ ${body} }`);
    for (const [j, ref] of chunk.entries()) {
      const issue = data[`r${j}`]?.issue;
      const snap = byRef.get(ref);
      if (!issue) { out.push({ theme: ref, error: 'not found or no access' }); continue; }
      const last = await latestStatusComment(token, issue);
      const start = dateField(issue, 'Start date');
      const target = dateField(issue, 'Target date');
      const changes = [];
      if (issue.state !== 'OPEN') changes.push(`theme is now ${issue.state} (closed ${issue.closedAt})`);
      if (snap) {
        if ((snap.targetDate ?? null) !== target) changes.push(`Target date changed ${snap.targetDate ?? 'none'} -> ${target ?? 'none'}`);
        if ((snap.startDate ?? null) !== start) changes.push(`Start date changed ${snap.startDate ?? 'none'} -> ${start ?? 'none'}`);
        const snapLast = (snap.priorStatusComments ?? []).at(-1)?.createdAt ?? null;
        if (last && last.createdAt !== snapLast) changes.push(`new status comment at ${last.createdAt}: ${last.body.trim().slice(0, 80)}`);
        const sum = issue.subIssuesSummary;
        if (sum && snap.githubSummary && (sum.total !== snap.githubSummary.total || sum.completed !== snap.githubSummary.completed)) {
          changes.push(`sub-issues ${snap.githubSummary.completed}/${snap.githubSummary.total} -> ${sum.completed}/${sum.total}`);
        }
      }
      out.push({
        theme: ref,
        url: issue.url,
        state: issue.state,
        closedAt: issue.closedAt,
        startDate: start,
        targetDate: target,
        openSubIssues: issue.subIssuesSummary ? issue.subIssuesSummary.total - issue.subIssuesSummary.completed : null,
        totalSubIssues: issue.subIssuesSummary?.total ?? null,
        lastStatusComment: last ? { createdAt: last.createdAt, body: last.body.trim(), url: last.url } : null,
        changes,
      });
    }
  }
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
}

main().catch((err) => {
  if (err instanceof RefreshError) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
  console.error('Fatal error:', err);
  process.exit(1);
});
