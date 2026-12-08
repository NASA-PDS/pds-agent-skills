import assert from 'node:assert/strict';
import test from 'node:test';
import { buildAll, buildBody } from './build-comments.mjs';

const M = '11/2026';

test('delayed full style has header, Why and Impact sections', () => {
  const body = buildBody({ action: 'comment+retarget', delayedSprints: 2, why: 'Because.', impact: 'None.' }, M, 'full');
  assert.equal(body, '📆 11/2026 status: Task is delayed 2 sprints.\n\n**Why was the task delayed?**\nBecause.\n\n**What is the impact of the delay?**\nNone.');
});

test('delayed short style is one paragraph and singular sprint', () => {
  const body = buildBody({ action: 'comment+retarget', delayedSprints: 1, why: 'Because.', impact: 'None.' }, M, 'short');
  assert.equal(body, '📆 11/2026 status: Task is delayed 1 sprint. Because. None.');
});

test('missing why/impact become HUMAN placeholders', () => {
  const body = buildBody({ action: 'comment+retarget', delayedSprints: 1 }, M, 'full');
  assert.equal((body.match(/\[HUMAN/g) ?? []).length, 2);
});

test('on-schedule uses statusText or the default', () => {
  assert.equal(buildBody({ action: 'comment', statusText: 'In work on schedule. Extra.' }, M), '📆 11/2026 status: In work on schedule. Extra.');
  assert.equal(buildBody({ action: 'comment' }, M), '📆 11/2026 status: In work on schedule.');
  assert.equal(buildBody({ action: 'comment+close' }, M), '📆 11/2026 status: All sub-tasks completed. Closing this theme.');
});

test('retarget without a delay (newly dated theme) is an on-schedule comment', () => {
  assert.equal(buildBody({ action: 'comment+retarget', delayedSprints: null, statusText: 'In work on schedule.' }, M), '📆 11/2026 status: In work on schedule.');
});

test('buildAll never approves and leaves skip/set-dates without a body', () => {
  const file = { statusMonth: M, decisions: [
    { theme: 'a#1', action: 'comment', approved: true },
    { theme: 'a#2', action: 'set-dates', approved: true, commentBody: 'stale' },
    { theme: 'a#3', action: 'skip' },
  ] };
  const summary = buildAll(file);
  assert.equal(file.decisions.every((d) => d.approved === false), true);
  assert.equal(file.decisions[1].commentBody, null);
  assert.equal(file.decisions[2].commentBody, null);
  assert.equal(summary.length, 3);
});

test('buildAll rejects a bad status month', () => {
  assert.throws(() => buildAll({ statusMonth: '2026-11', decisions: [] }));
});
