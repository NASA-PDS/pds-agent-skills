#!/usr/bin/env node

/**
 * Release Theme Status Poster
 *
 * Applies the user's APPROVED Release Theme status decisions to GitHub: sets the
 * Start/Target date issue fields, posts the monthly "📆 MM/YYYY status" comment,
 * and closes completed themes. DEFAULT IS A DRY RUN: it prints exactly what would
 * happen (using live values read via queries) and writes nothing.
 *
 * Usage:
 *   node post-theme-status.mjs <decisions.json> [--apply] [--only OWNER/REPO#N] [--allow-non-sprint-end]
 *
 * Options:
 *   --apply                  Perform writes, for decisions with "approved": true only
 *   --only <OWNER/REPO#N>    Restrict the run (dry run or apply) to a single theme
 *   --allow-non-sprint-end   Allow a retarget date that is not a sprint end date
 *   --help                   Show this help
 *
 * decisions.json:
 *   { "project": {"owner":"NASA-PDS","number":34}, "statusMonth":"11/2026",
 *     "decisions":[ { "theme":"NASA-PDS/repo#123",
 *        "action":"comment"|"comment+close"|"comment+retarget"|"set-dates"|"skip",
 *        "commentBody":"...", "newTargetDate":"YYYY-MM-DD"|null,
 *        "newStartDate":"YYYY-MM-DD"|null, "approved":true|false } ] }
 *
 * Order per theme: set dates -> comment -> close. Execution stops at the first
 * failed mutation. Every applied action (before/after) is appended to
 * <decisions-file>.applied.json, even on partial failure.
 *
 * Environment:
 *   GITHUB_TOKEN   Required (falls back to `gh auth token`). Needs issue write access
 *                  for --apply; read access suffices for a dry run.
 *
 * Security:
 *   - Token sourced from environment / gh CLI only, never logged
 *   - Only three mutations are allowlisted: addComment, closeIssue (COMPLETED or NOT_PLANNED),
 *     setIssueFieldValue. The transport throws on any other mutation.
 */

import { readFileSync, writeFileSync, existsSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sprintOnOrAfter } from '../../shared-resources/sprint-schedule.mjs';

const GRAPHQL_URL = 'https://api.github.com/graphql';
export const ACTIONS = ['comment', 'comment+close', 'comment+retarget', 'set-dates', 'skip'];
const COMMENT_ACTIONS = new Set(['comment', 'comment+close', 'comment+retarget']);
const DATE_ACTIONS = new Set(['set-dates', 'comment+retarget']);
const STATUS_PREFIX = '📆 ';
const USAGE = 'Usage: node post-theme-status.mjs <decisions.json> [--apply] [--only OWNER/REPO#N] [--allow-non-sprint-end]';

export class UsageError extends Error {}
export class GitHubApiError extends Error {}
export class DisallowedMutationError extends Error {}
export class ValidationError extends Error {
  constructor(errors) {
    super(`Validation failed:\n  - ${errors.join('\n  - ')}`);
    this.errors = errors;
  }
}

// ---------------------------------------------------------------------------
// GraphQL documents
// ---------------------------------------------------------------------------
export const ADD_COMMENT = `mutation($input: AddCommentInput!) { addComment(input: $input) { commentEdge { node { url } } } }`;
export const CLOSE_ISSUE = `mutation($input: CloseIssueInput!) { closeIssue(input: $input) { issue { id state } } }`;
export const SET_FIELD = `mutation($input: SetIssueFieldValueInput!) { setIssueFieldValue(input: $input) { issue { id } } }`;

const ISSUE_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      id state url
      issueFieldValues(first: 20) {
        nodes { __typename ... on IssueFieldDateValue { field { ... on IssueFieldDate { name } } value } }
      }
      comments(last: 100) { pageInfo { hasPreviousPage startCursor } nodes { body url } }
    }
  }
}`;

// Older comments, newest page first, until the status comment is found or history ends
const OLDER_COMMENTS_QUERY = `
query($id: ID!, $before: String) {
  node(id: $id) {
    ... on Issue { comments(last: 100, before: $before) { pageInfo { hasPreviousPage startCursor } nodes { body url } } }
  }
}`;

const FIELDS_QUERY = `
query($owner: String!) {
  organization(login: $owner) {
    issueFields(first: 30) { nodes { __typename ... on IssueFieldDate { id name } } }
  }
}`;

// ---------------------------------------------------------------------------
// Mutation allowlist
// ---------------------------------------------------------------------------
const ALLOWED_MUTATIONS = new Set(['addComment', 'closeIssue', 'setIssueFieldValue']);

/** Throws DisallowedMutationError unless `text` is exactly one allowlisted mutation. */
export function assertAllowedMutation(text, variables = {}) {
  const t = String(text);
  if (!/^\s*mutation\b/.test(t)) throw new DisallowedMutationError('Not a mutation document');
  const calls = [...t.matchAll(/\b(\w+)\s*\(\s*input\s*:/g)].map((m) => m[1]);
  if (calls.length !== 1 || !ALLOWED_MUTATIONS.has(calls[0])) {
    throw new DisallowedMutationError(`Mutation not allowlisted: ${calls.join(',') || t.slice(0, 60)}`);
  }
  if (calls[0] === 'closeIssue' && !['COMPLETED', 'NOT_PLANNED'].includes(variables?.input?.stateReason)) {
    throw new DisallowedMutationError('closeIssue is only allowed with stateReason COMPLETED or NOT_PLANNED');
  }
  return calls[0];
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------
const THEME_RE = /^([\w.-]+)\/([\w.-]+)#(\d+)$/;

export function isValidDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export function parseTheme(ref) {
  const m = THEME_RE.exec(ref || '');
  return m ? { owner: m[1], repo: m[2], number: Number(m[3]) } : null;
}

const isSprintEnd = (date) => {
  try { return sprintOnOrAfter(date)?.end === date; } catch { return false; }
};

/**
 * Validate the whole decisions file. Returns an array of error strings (empty = valid).
 * @param {object} file parsed decisions.json
 * @param {{allowNonSprintEnd?: boolean}} [opts]
 */
export function validateDecisions(file, { allowNonSprintEnd = false } = {}) {
  const errors = [];
  if (!file || typeof file !== 'object') return ['decisions file must be a JSON object'];
  if (!file.project?.owner || !Number.isInteger(file.project?.number)) {
    errors.push('project.owner and integer project.number are required');
  }
  const month = file.statusMonth;
  if (typeof month !== 'string' || !/^(0[1-9]|1[0-2])\/\d{4}$/.test(month)) {
    errors.push(`statusMonth must be MM/YYYY, got "${month}"`);
  }
  if (!Array.isArray(file.decisions)) return [...errors, 'decisions must be an array'];

  const seen = new Set();
  file.decisions.forEach((d, i) => {
    const id = `decision ${i + 1} (${d?.theme ?? 'no theme'})`;
    const err = (msg) => errors.push(`${id}: ${msg}`);
    if (!parseTheme(d?.theme)) { err('theme must look like OWNER/REPO#123'); return; }
    if (seen.has(d.theme)) err('duplicate theme');
    seen.add(d.theme);
    if (!ACTIONS.includes(d.action)) { err(`unknown action "${d.action}"`); return; }
    if (typeof d.approved !== 'boolean') err('approved must be true or false');
    if (typeof d.commentBody === 'string' && d.commentBody.includes('[HUMAN')) {
      err('commentBody contains an unresolved [HUMAN placeholder');
    }
    for (const key of ['newTargetDate', 'newStartDate']) {
      if (d[key] != null && !isValidDate(d[key])) err(`${key} must be a valid YYYY-MM-DD date, got "${d[key]}"`);
    }
    if (COMMENT_ACTIONS.has(d.action)) {
      const body = d.commentBody;
      if (typeof body !== 'string' || body.trim() === '') {
        err('commentBody is required for this action');
      } else {
        const m = /^📆 (\d{2}\/\d{4}) status:/.exec(body);
        if (!m) err('commentBody must start with "📆 MM/YYYY status:"');
        else if (m[1] !== month) err(`commentBody month ${m[1]} does not match statusMonth ${month}`);
      }
    }
    if (d.closeReason != null && !['COMPLETED', 'NOT_PLANNED'].includes(d.closeReason)) {
      err('closeReason must be COMPLETED or NOT_PLANNED');
    }
    if (d.action === 'comment+retarget' && !d.newTargetDate) err('newTargetDate is required for comment+retarget');
    if (DATE_ACTIONS.has(d.action) && d.newTargetDate && isValidDate(d.newTargetDate)
        && !allowNonSprintEnd && !isSprintEnd(d.newTargetDate)) {
      err(`newTargetDate ${d.newTargetDate} is not a sprint end date (use --allow-non-sprint-end to override)`);
    }
    if (d.action === 'set-dates' && !d.newTargetDate && !d.newStartDate) {
      err('set-dates requires newStartDate and/or newTargetDate');
    }
    if (d.newStartDate && d.newTargetDate && isValidDate(d.newStartDate) && isValidDate(d.newTargetDate)
        && d.newStartDate > d.newTargetDate) {
      err(`newStartDate ${d.newStartDate} is after newTargetDate ${d.newTargetDate}`);
    }
  });
  return errors;
}

// ---------------------------------------------------------------------------
// Live state
// ---------------------------------------------------------------------------
/**
 * Read live issue state and date field ids (queries only).
 * @returns {{fieldIds:{'Start date'?:string,'Target date'?:string}, issues:Object<string,object>}}
 */
export async function fetchLiveState(transport, file, { only = null } = {}) {
  const fieldIds = {};
  const { data } = await transport.query(FIELDS_QUERY, { owner: file.project.owner });
  for (const n of data.organization?.issueFields?.nodes || []) {
    if (n?.id && (n.name === 'Start date' || n.name === 'Target date')) fieldIds[n.name] = n.id;
  }
  const issues = {};
  for (const d of file.decisions) {
    if (d.action === 'skip' || (only && d.theme !== only)) continue;
    const t = parseTheme(d.theme);
    const res = await transport.query(ISSUE_QUERY, { owner: t.owner, name: t.repo, number: t.number });
    const issue = res.data.repository?.issue;
    if (!issue) { issues[d.theme] = { exists: false }; continue; }
    let start = null, target = null;
    for (const v of issue.issueFieldValues?.nodes || []) {
      if (v?.__typename !== 'IssueFieldDateValue') continue;
      const date = v.value ? v.value.slice(0, 10) : null;
      if (v.field?.name === 'Start date') start = date;
      if (v.field?.name === 'Target date') target = date;
    }
    const toComment = (c) => ({ body: c.body || '', url: c.url });
    const comments = (issue.comments?.nodes || []).filter(Boolean).map(toComment);
    // Page back through history so a busy issue cannot hide this month's status comment
    const statusPrefix = `${STATUS_PREFIX}${file.statusMonth} status`;
    let page = issue.comments?.pageInfo;
    while (page?.hasPreviousPage && !comments.some((c) => c.body.trim().startsWith(statusPrefix))) {
      const older = await transport.query(OLDER_COMMENTS_QUERY, { id: issue.id, before: page.startCursor });
      const conn = older.data.node?.comments;
      if (!conn) break;
      comments.unshift(...(conn.nodes || []).filter(Boolean).map(toComment));
      page = conn.pageInfo;
    }
    issues[d.theme] = { exists: true, id: issue.id, state: issue.state, url: issue.url, start, target, comments };
  }
  return { fieldIds, issues };
}

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------
/**
 * Turn decisions + live state into a plan. Pure: performs no I/O.
 * @param {object} file parsed decisions file (validated)
 * @param {{fieldIds:object, issues:object}} live
 * @param {{apply?:boolean, only?:string|null}} [opts]
 * @returns {{statusMonth:string, apply:boolean, errors:string[], themes:object[]}}
 */
export function planActions(file, live, { apply = false, only = null } = {}) {
  const errors = [];
  const themes = [];
  if (only && !file.decisions.some((d) => d.theme === only)) errors.push(`--only theme ${only} is not in the decisions file`);
  const prefix = `${STATUS_PREFIX}${file.statusMonth} status`;

  for (const d of file.decisions) {
    if (only && d.theme !== only) continue;
    const entry = {
      theme: d.theme, action: d.action, approved: d.approved === true,
      write: apply && d.approved === true, steps: [], notes: [], errors: [], live: null
    };
    themes.push(entry);
    if (d.action === 'skip') { entry.notes.push('action is skip: nothing to do'); continue; }
    const state = live.issues?.[d.theme];
    if (!state?.exists) {
      entry.errors.push('issue not found (or no access)');
      errors.push(`${d.theme}: issue not found (or no access)`);
      continue;
    }
    entry.live = { id: state.id, state: state.state, start: state.start, target: state.target, url: state.url };

    if (DATE_ACTIONS.has(d.action)) {
      const changes = [];
      for (const [name, key, cur] of [['Start date', 'newStartDate', state.start], ['Target date', 'newTargetDate', state.target]]) {
        const next = d[key];
        if (!next) continue;
        if (next === cur) { entry.notes.push(`${name} already ${cur}: no change`); continue; }
        const fieldId = live.fieldIds?.[name];
        if (!fieldId) { entry.errors.push(`issue field "${name}" not found in organization`); continue; }
        changes.push({ name, fieldId, before: cur, after: next });
      }
      const effTarget = d.newTargetDate || state.target;
      // Fall back to the live Start date so a Target-only change is checked against it
      const effStart = d.newStartDate || state.start;
      if (effStart && effTarget && effStart > effTarget) {
        entry.errors.push(`newStartDate ${effStart} is after effective target date ${effTarget}`);
      }
      if (changes.length) entry.steps.push({ type: 'setDates', changes });
    } else if (d.newStartDate || d.newTargetDate) {
      entry.notes.push(`dates ignored for action ${d.action}`);
    }
    if (d.action === 'set-dates') {
      // Statusing-window rule: a theme whose Start date is on or before today needs a status comment too.
      const startAfter = d.newStartDate || state.start;
      if (startAfter && startAfter <= new Date().toISOString().slice(0, 10)) {
        entry.notes.push(`WARNING: Start date ${startAfter} is on or before today, so this theme is in the current statusing window and also needs a status comment (use comment+retarget)`);
      }
    }

    if (COMMENT_ACTIONS.has(d.action)) {
      const dup = state.comments?.find((c) => c.body.trim().startsWith(prefix));
      if (dup) entry.notes.push(`comment skipped: a "${prefix}" comment already exists (${dup.url || 'no url'})`);
      else entry.steps.push({ type: 'comment', body: d.commentBody });
    }
    if (d.action === 'comment+close') {
      if (state.state === 'CLOSED') entry.notes.push('close skipped: issue already closed');
      else entry.steps.push({ type: 'close', reason: d.closeReason || 'COMPLETED' });
    }
    entry.issueId = state.id;
    for (const e of entry.errors) errors.push(`${d.theme}: ${e}`);
  }
  return { statusMonth: file.statusMonth, apply, errors, themes };
}

/** Human-readable plan (the dry-run output). */
export function formatPlan(plan) {
  const out = [];
  out.push(plan.apply ? 'APPLY MODE: approved decisions will be written' : 'DRY RUN: nothing will be written');
  for (const t of plan.themes) {
    out.push('', `=== ${t.theme}  [${t.action}]  approved=${t.approved}${plan.apply ? (t.write ? '  WILL WRITE' : '  not written (not approved)') : ''}`);
    if (t.live) out.push(`  live: state=${t.live.state} start=${t.live.start ?? 'unset'} target=${t.live.target ?? 'unset'}`);
    for (const n of t.notes) out.push(`  note: ${n}`);
    for (const e of t.errors) out.push(`  ERROR: ${e}`);
    for (const s of t.steps) {
      if (s.type === 'setDates') for (const c of s.changes) out.push(`  would set ${c.name}: ${c.before ?? 'unset'} -> ${c.after}`);
      if (s.type === 'comment') out.push('  would post comment:', ...s.body.split('\n').map((l) => `    | ${l}`));
      if (s.type === 'close') out.push(`  would close issue (${s.reason || 'COMPLETED'})`);
    }
    if (!t.steps.length && !t.errors.length) out.push('  (no writes)');
  }
  return out.join('\n');
}

// ---------------------------------------------------------------------------
// Applied log (append-only)
// ---------------------------------------------------------------------------
export function appendAppliedLog(path, entries) {
  let existing = [];
  if (existsSync(path)) {
    try { existing = JSON.parse(readFileSync(path, 'utf8')); } catch { existing = []; }
    if (!Array.isArray(existing)) existing = [];
  }
  writeFileSync(path, JSON.stringify([...existing, ...entries], null, 2));
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------
/**
 * Execute the writable themes of a plan, stopping at the first failure.
 * @param {object} plan output of planActions
 * @param {{mutate:(text:string, vars:object)=>Promise<object>}} transport
 * @param {{logPath?:string}} [opts]
 * @returns {Promise<{entries:object[], error:Error|null}>}
 */
export async function applyPlan(plan, transport, { logPath = null } = {}) {
  const entries = [];
  const record = (entry) => {
    entries.push(entry);
    if (logPath) appendAppliedLog(logPath, [entry]);
  };
  if (plan.errors.length) return { entries, error: new ValidationError(plan.errors) };

  for (const t of plan.themes) {
    if (!t.write) continue;
    for (const step of t.steps) {
      const base = { at: new Date().toISOString(), theme: t.theme, type: step.type };
      try {
        if (step.type === 'setDates') {
          await transport.mutate(SET_FIELD, {
            input: { issueId: t.issueId, issueFields: step.changes.map((c) => ({ fieldId: c.fieldId, dateValue: c.after })) }
          });
          record({ ...base, ok: true, changes: step.changes.map(({ name, before, after }) => ({ field: name, before, after })) });
        } else if (step.type === 'comment') {
          const res = await transport.mutate(ADD_COMMENT, { input: { subjectId: t.issueId, body: step.body } });
          const url = res?.data?.addComment?.commentEdge?.node?.url ?? null;
          record({ ...base, ok: true, url, body: step.body });
        } else if (step.type === 'close') {
          const reason = step.reason || 'COMPLETED';
          await transport.mutate(CLOSE_ISSUE, { input: { issueId: t.issueId, stateReason: reason } });
          record({ ...base, ok: true, before: { state: t.live.state }, after: { state: 'CLOSED', stateReason: reason } });
        }
      } catch (err) {
        record({ ...base, ok: false, error: String(err.message || err) });
        return { entries, error: err };
      }
    }
  }
  return { entries, error: null };
}

// ---------------------------------------------------------------------------
// Real transport
// ---------------------------------------------------------------------------
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const TOLERATED_ERROR_TYPES = new Set(['NOT_FOUND', 'FORBIDDEN']);

export function resolveToken() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  try {
    const t = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (t) return t;
  } catch {
    // gh missing or unauthenticated
  }
  return null;
}

/** Real GraphQL transport: { query, mutate }. Mutations are allowlist-checked before sending. */
export function createTransport(token) {
  const headers = {
    'Authorization': `Bearer ${token}`,
    'Content-Type': 'application/json',
    'Accept': 'application/vnd.github+json',
    'User-Agent': 'pds-theme-status-poster/1.0'
  };
  async function fetchWithRetry(body, retries) {
    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        const response = await fetch(GRAPHQL_URL, { method: 'POST', headers, body });
        const limited = response.status === 429 ||
          (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0');
        if (limited) {
          const reset = response.headers.get('x-ratelimit-reset');
          const waitMs = reset ? Math.max(0, parseInt(reset, 10) * 1000 - Date.now()) + 1000
            : parseInt(response.headers.get('retry-after') || '60', 10) * 1000;
          console.error(`Rate limited. Waiting ${Math.ceil(waitMs / 1000)}s before retry...`);
          await sleep(waitMs);
          continue;
        }
        if (!response.ok) throw new GitHubApiError(`HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`);
        return response;
      } catch (err) {
        if (attempt === retries) throw err;
        await sleep(Math.pow(2, attempt) * 1000);
      }
    }
    throw new GitHubApiError('Retries exhausted');
  }
  async function run(text, variables, retries, { tolerate = true } = {}) {
    const response = await fetchWithRetry(JSON.stringify({ query: text, variables }), retries);
    const json = await response.json();
    const errors = json.errors || [];
    // Partial errors are tolerated for reads only; a mutation with any error did not (fully) apply
    const fatal = tolerate ? errors.filter((e) => !TOLERATED_ERROR_TYPES.has(e.type)) : errors;
    if (fatal.length > 0 || !json.data) throw new GitHubApiError(`GraphQL error: ${errors.map((e) => e.message).join('; ')}`);
    return { data: json.data, partialErrors: errors };
  }
  return {
    async query(text, variables = {}) {
      if (/^\s*mutation\b/i.test(text)) throw new DisallowedMutationError('query() refuses mutations; use mutate()');
      return run(text, variables, 4);
    },
    async mutate(text, variables = {}) {
      assertAllowedMutation(text, variables);
      // Single attempt on failures: a blind retry could post a duplicate comment.
      return run(text, variables, 1, { tolerate: false });
    }
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
export const parseArgs = (argv) => {
  const parsed = { positional: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const flag = argv[i].slice(2);
      if (flag === 'only' && i + 1 < argv.length) { parsed.flags.only = argv[++i]; }
      else parsed.flags[flag] = true;
    } else parsed.positional.push(argv[i]);
  }
  return parsed;
};

export async function main(argv = process.argv.slice(2), transportFactory = createTransport) {
  const { positional, flags } = parseArgs(argv);
  if (flags.help || flags.h) { console.log(USAGE); return 0; }
  if (positional.length !== 1) throw new UsageError('Exactly one decisions.json path is required');
  const path = positional[0];
  const file = JSON.parse(readFileSync(path, 'utf8'));
  const apply = flags.apply === true;
  const only = typeof flags.only === 'string' ? flags.only : null;

  const errors = validateDecisions(file, { allowNonSprintEnd: flags['allow-non-sprint-end'] === true });
  if (only && !file.decisions?.some?.((d) => d.theme === only)) errors.push(`--only theme ${only} is not in the decisions file`);
  if (errors.length) throw new ValidationError(errors);

  const token = resolveToken();
  if (!token) throw new UsageError('GITHUB_TOKEN is required (export GITHUB_TOKEN=$(gh auth token))');
  const transport = transportFactory(token);

  const live = await fetchLiveState(transport, file, { only });
  const plan = planActions(file, live, { apply, only });
  console.log(formatPlan(plan));
  if (plan.errors.length) throw new ValidationError(plan.errors);
  if (!apply) { console.log('\nDry run complete. No writes were made. Re-run with --apply to post approved decisions.'); return 0; }

  const logPath = `${path}.applied.json`;
  const { entries, error } = await applyPlan(plan, transport, { logPath });
  console.log(`\nApplied ${entries.filter((e) => e.ok).length} action(s); log: ${logPath}`);
  if (error) { console.error(`Stopped at first failure: ${error.message}`); return 1; }
  return 0;
}

const isDirect = process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (isDirect) {
  main().then((code) => process.exit(code)).catch((err) => {
    console.error('Fatal error:', err instanceof ValidationError || err instanceof UsageError ? err.message : err);
    process.exit(1);
  });
}
