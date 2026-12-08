#!/usr/bin/env node
// Offline tests. Run: node test-post-theme-status.mjs
// Uses a fake transport only; no network access and no real GitHub mutation.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  validateDecisions, planActions, applyPlan, fetchLiveState, assertAllowedMutation,
  DisallowedMutationError, SET_FIELD, ADD_COMMENT, CLOSE_ISSUE
} from './post-theme-status.mjs';
import { nextSprintEnds } from '../../shared-resources/sprint-schedule.mjs';

const SPRINT_END = nextSprintEnds('2026-12-01', 1)[0].end;
const NON_SPRINT_END = '2026-12-02';
const MONTH = '11/2026';
const BODY = `📆 ${MONTH} status: In work on schedule.`;
const T1 = 'NASA-PDS/repo#1';
const T2 = 'NASA-PDS/repo#2';

const file = (decisions) => ({ project: { owner: 'NASA-PDS', number: 34 }, statusMonth: MONTH, decisions });
const dec = (o) => ({ theme: T1, action: 'comment', commentBody: BODY, newTargetDate: null, newStartDate: null, approved: true, ...o });

/** Fake transport: records calls; enforces the real mutation allowlist. */
function fakeTransport({ issues = {}, failOn = null } = {}) {
  const calls = { queries: [], mutations: [] };
  return {
    calls,
    async query(text, vars) {
      calls.queries.push(text);
      assert.ok(!/^\s*mutation/.test(text), 'query() must not carry a mutation');
      if (text.includes('issueFields(first')) {
        return { data: { organization: { issueFields: { nodes: [
          { __typename: 'IssueFieldDate', id: 'F_START', name: 'Start date' },
          { __typename: 'IssueFieldDate', id: 'F_TARGET', name: 'Target date' },
          { __typename: 'IssueFieldText' }
        ] } } } };
      }
      const key = `${vars.owner}/${vars.name}#${vars.number}`;
      const i = issues[key];
      if (!i) return { data: { repository: { issue: null } } };
      return { data: { repository: { issue: {
        id: `ID_${vars.number}`, state: i.state ?? 'OPEN', url: `https://x/${vars.number}`,
        issueFieldValues: { nodes: [
          { __typename: 'IssueFieldDateValue', field: { name: 'Start date' }, value: i.start ?? null },
          { __typename: 'IssueFieldDateValue', field: { name: 'Target date' }, value: i.target ?? null }
        ] },
        comments: { nodes: (i.comments || []).map((body) => ({ body, url: 'https://c' })) }
      } } } };
    },
    async mutate(text, vars) {
      assertAllowedMutation(text, vars); // throws on anything not allowlisted
      const name = /(addComment|closeIssue|setIssueFieldValue)\(/.exec(text)[1];
      if (failOn === name) throw new Error(`boom ${name}`);
      calls.mutations.push({ name, vars });
      return { data: { addComment: { commentEdge: { node: { url: 'https://new-comment' } } } } };
    }
  };
}

const ISSUES = {
  'NASA-PDS/repo#1': { start: '2026-01-02', target: '2026-12-01' },
  'NASA-PDS/repo#2': { start: '2026-01-02', target: '2026-12-01' }
};

async function plan(f, transport, opts = {}) {
  const live = await fetchLiveState(transport, f, { only: opts.only });
  return planActions(f, live, opts);
}

// ---- validation ----
test('validation accepts a good file', () => {
  assert.deepEqual(validateDecisions(file([dec({}), dec({ theme: T2, action: 'skip', approved: false })])), []);
});

test('validation rejects each bad case', () => {
  const bad = (d, opts) => validateDecisions(file([dec(d)]), opts);
  assert.match(bad({ action: 'delete' })[0], /unknown action/);
  assert.match(bad({ commentBody: `${BODY} [HUMAN: why?]` })[0], /\[HUMAN/);
  assert.match(bad({ commentBody: '' })[0], /commentBody is required/);
  assert.match(bad({ commentBody: undefined })[0], /commentBody is required/);
  assert.match(bad({ commentBody: 'status: fine' })[0], /must start with/);
  assert.match(bad({ commentBody: '📆 10/2026 status: ok' })[0], /does not match statusMonth/);
  assert.match(bad({ action: 'comment+retarget' })[0], /newTargetDate is required/);
  assert.match(bad({ action: 'comment+retarget', newTargetDate: NON_SPRINT_END })[0], /not a sprint end/);
  assert.deepEqual(bad({ action: 'comment+retarget', newTargetDate: NON_SPRINT_END }, { allowNonSprintEnd: true }), []);
  assert.deepEqual(bad({ action: 'comment+retarget', newTargetDate: SPRINT_END }), []);
  assert.match(bad({ action: 'set-dates', commentBody: undefined })[0], /requires newStartDate/);
  assert.match(bad({ action: 'set-dates', newTargetDate: '2026-13-45' })[0], /valid YYYY-MM-DD/);
  assert.match(bad({ action: 'set-dates', newStartDate: '12/01/2026' })[0], /valid YYYY-MM-DD/);
  assert.match(bad({ action: 'set-dates', newStartDate: '2027-12-01', newTargetDate: SPRINT_END })[0], /after newTargetDate/);
  assert.match(bad({ action: 'set-dates', newTargetDate: NON_SPRINT_END })[0], /not a sprint end/);
  assert.deepEqual(bad({ action: 'set-dates', newTargetDate: NON_SPRINT_END }, { allowNonSprintEnd: true }), []);
  assert.match(validateDecisions(file([dec({}), dec({})]))[0], /duplicate/);
});

test('a Target-only change is checked against the live Start date', async () => {
  const t = fakeTransport({ issues: { [T1]: { start: '2027-06-01', target: '2027-07-01' } } });
  const f = file([dec({ action: 'set-dates', newTargetDate: SPRINT_END, commentBody: null })]);
  const p = await plan(f, t, { apply: true });
  assert.match(p.errors[0], /is after effective target date/);
});

test('any GraphQL error on a mutation fails it (only reads tolerate partial errors)', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    data: { addComment: null }, errors: [{ type: 'FORBIDDEN', message: 'nope' }]
  }), { status: 200 });
  try {
    const { createTransport } = await import('./post-theme-status.mjs');
    const transport = createTransport('t');
    await assert.rejects(() => transport.mutate(ADD_COMMENT, { input: { subjectId: 'x', body: 'y' } }), /GraphQL error/);
    const read = await transport.query('query { viewer { login } }');
    assert.equal(read.partialErrors.length, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('status comment is found by paging back through older comments', async () => {
  const base = fakeTransport({ issues: { [T1]: ISSUES[T1] } });
  const older = { body: `📆 ${MONTH} status: earlier`, url: 'https://old' };
  const transport = {
    ...base,
    async query(text, vars) {
      if (/comments\(last: 100, before/.test(text)) {
        return { data: { node: { comments: { pageInfo: { hasPreviousPage: false }, nodes: [older] } } } };
      }
      const res = await base.query(text, vars);
      const issue = res.data.repository?.issue;
      if (issue) issue.comments.pageInfo = { hasPreviousPage: true, startCursor: 'c1' };
      return res;
    }
  };
  const live = await fetchLiveState(transport, file([dec({})]));
  assert.ok(live.issues[T1].comments.some((c) => c.url === 'https://old'));
});

// ---- planning / dry run ----
test('dry-run plan issues ZERO mutations', async () => {
  const t = fakeTransport({ issues: ISSUES });
  const f = file([dec({ action: 'comment+retarget', newTargetDate: SPRINT_END, newStartDate: '2026-02-01', commentBody: BODY })]);
  const p = await plan(f, t, { apply: false });
  assert.equal(p.errors.length, 0);
  assert.equal(p.themes[0].write, false);
  assert.deepEqual(p.themes[0].steps.map((s) => s.type), ['setDates', 'comment']);
  const r = await applyPlan(p, t);
  assert.equal(r.entries.length, 0);
  assert.equal(t.calls.mutations.length, 0);
  assert.ok(t.calls.queries.length > 0);
});

test('--apply issues only approved decisions in order dates -> comment -> close', async () => {
  const t = fakeTransport({ issues: ISSUES });
  const f = file([
    dec({ action: 'comment+retarget', newTargetDate: SPRINT_END, approved: true }),
    dec({ theme: T2, action: 'comment+close', commentBody: `📆 ${MONTH} status: All sub-tasks completed.`, approved: false })
  ]);
  const p = await plan(f, t, { apply: true });
  const r = await applyPlan(p, t);
  assert.equal(r.error, null);
  assert.deepEqual(t.calls.mutations.map((m) => m.name), ['setIssueFieldValue', 'addComment']);
  assert.deepEqual(t.calls.mutations[0].vars.input, { issueId: 'ID_1', issueFields: [{ fieldId: 'F_TARGET', dateValue: SPRINT_END }] });
  assert.ok(t.calls.mutations.every((m) => m.vars.input.issueId === 'ID_1' || m.vars.input.subjectId === 'ID_1'));
});

test('dates -> comment -> close order for comment+close with set dates unaffected', async () => {
  const t = fakeTransport({ issues: ISSUES });
  const f = file([dec({ action: 'comment+close', commentBody: `📆 ${MONTH} status: All sub-tasks completed.` })]);
  const r = await applyPlan(await plan(f, t, { apply: true }), t);
  assert.equal(r.error, null);
  assert.deepEqual(t.calls.mutations.map((m) => m.name), ['addComment', 'closeIssue']);
  assert.equal(t.calls.mutations[1].vars.input.stateReason, 'COMPLETED');
});

test('--only restricts apply to one theme', async () => {
  const t = fakeTransport({ issues: ISSUES });
  const f = file([dec({}), dec({ theme: T2 })]);
  const r = await applyPlan(await plan(f, t, { apply: true, only: T2 }), t);
  assert.equal(r.error, null);
  assert.equal(t.calls.mutations.length, 1);
  assert.equal(t.calls.mutations[0].vars.input.subjectId, 'ID_2');
});

test('idempotent: existing matching comment is skipped; closed issue not re-closed', async () => {
  const t = fakeTransport({ issues: { [T1]: { ...ISSUES[T1], state: 'CLOSED', comments: [`📆 ${MONTH} status: earlier text`] } } });
  const f = file([dec({ action: 'comment+close', commentBody: `📆 ${MONTH} status: All sub-tasks completed.` })]);
  const p = await plan(f, t, { apply: true });
  assert.equal(p.themes[0].steps.length, 0);
  assert.ok(p.themes[0].notes.some((n) => /already exists/.test(n)));
  assert.ok(p.themes[0].notes.some((n) => /already closed/.test(n)));
  await applyPlan(p, t);
  assert.equal(t.calls.mutations.length, 0);
});

test('missing issue is a plan error and blocks all writes', async () => {
  const t = fakeTransport({ issues: { [T1]: ISSUES[T1] } });
  const f = file([dec({}), dec({ theme: T2 })]);
  const p = await plan(f, t, { apply: true });
  assert.equal(p.errors.length, 1);
  const r = await applyPlan(p, t);
  assert.ok(r.error);
  assert.equal(t.calls.mutations.length, 0);
});

test('start date after live target is a plan error', async () => {
  const t = fakeTransport({ issues: ISSUES });
  const f = file([dec({ action: 'set-dates', commentBody: undefined, newStartDate: '2027-06-01' })]);
  const p = await plan(f, t, { apply: true });
  assert.match(p.errors[0], /after effective target/);
});

// ---- failure handling ----
test('stops at first mutation failure and still writes the applied log', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pts-'));
  const logPath = join(dir, 'decisions.json.applied.json');
  const t = fakeTransport({ issues: ISSUES, failOn: 'addComment' });
  const f = file([
    dec({ action: 'comment+retarget', newTargetDate: SPRINT_END }),
    dec({ theme: T2 })
  ]);
  const r = await applyPlan(await plan(f, t, { apply: true }), t, { logPath });
  assert.ok(r.error);
  assert.deepEqual(t.calls.mutations.map((m) => m.name), ['setIssueFieldValue']);
  assert.ok(existsSync(logPath));
  const log = JSON.parse(readFileSync(logPath, 'utf8'));
  assert.deepEqual(log.map((e) => [e.type, e.ok]), [['setDates', true], ['comment', false]]);
  assert.deepEqual(log[0].changes[0], { field: 'Target date', before: '2026-12-01', after: SPRINT_END });
});

test('applied log is append-only across runs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pts-'));
  const logPath = join(dir, 'd.applied.json');
  for (const th of [T1, T2]) {
    const t = fakeTransport({ issues: ISSUES });
    await applyPlan(await plan(file([dec({ theme: th })]), t, { apply: true }), t, { logPath });
  }
  assert.equal(JSON.parse(readFileSync(logPath, 'utf8')).length, 2);
});

test('non-approved decisions never write', async () => {
  const t = fakeTransport({ issues: ISSUES });
  const f = file([dec({ approved: false }), dec({ theme: T2, action: 'comment+close', approved: false, commentBody: BODY })]);
  const r = await applyPlan(await plan(f, t, { apply: true }), t);
  assert.equal(r.entries.length, 0);
  assert.equal(t.calls.mutations.length, 0);
});

// ---- allowlist ----
test('allowlist guard rejects other mutations and allows the three', async () => {
  assert.doesNotThrow(() => assertAllowedMutation(ADD_COMMENT, {}));
  assert.doesNotThrow(() => assertAllowedMutation(SET_FIELD, {}));
  assert.doesNotThrow(() => assertAllowedMutation(CLOSE_ISSUE, { input: { stateReason: 'COMPLETED' } }));
  assert.doesNotThrow(() => assertAllowedMutation(CLOSE_ISSUE, { input: { stateReason: 'NOT_PLANNED' } }));
  assert.throws(() => assertAllowedMutation(CLOSE_ISSUE, { input: { stateReason: 'DUPLICATE' } }), DisallowedMutationError);
  assert.throws(() => assertAllowedMutation(CLOSE_ISSUE, { input: {} }), DisallowedMutationError);
  assert.throws(() => assertAllowedMutation('mutation($i: X!){ deleteIssue(input:$i){ clientMutationId } }'), DisallowedMutationError);
  assert.throws(() => assertAllowedMutation('mutation($i: X!){ addComment(input:$i){ x } deleteIssue(input:$i){ y } }'), DisallowedMutationError);
  assert.throws(() => assertAllowedMutation('query { viewer { login } }'), DisallowedMutationError);
  const t = fakeTransport();
  await assert.rejects(t.mutate('mutation($i: X!){ closeIssue2(input:$i){ x } }', {}), DisallowedMutationError);
  assert.equal(t.calls.mutations.length, 0);
});
