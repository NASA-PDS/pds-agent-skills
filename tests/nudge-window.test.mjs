import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { classify } from '../static/marketplace/skills/triaging-open-prs/scripts/triage-prs.mjs';
import { filterByRecentReport } from '../static/marketplace/skills/triaging-open-prs/scripts/nudge-window.mjs';
import { NOW, OPTIONS, githubRecord } from './helpers.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (n) => new Date(NOW - n * DAY_MS).toISOString();

const idleDraft = () => classify(githubRecord('draftIdle'), OPTIONS);
const key = (rec) => `${rec.repo}#${rec.number}`;

describe('#79 nudges are coordinated with the stale-PR report', () => {
  it('skips a nudge for a draft the report flagged inside the window', () => {
    const rec = idleDraft();
    const [out] = filterByRecentReport([rec], [{ pr: key(rec), reportedAt: daysAgo(3) }], 7, NOW);
    assert.equal(out.route, 'skip');
    assert.match(out.reasons.join(' '), /flagged by the stale-PR report 3 days ago/);
  });

  it('still nudges a draft the report flagged outside the window', () => {
    const rec = idleDraft();
    const [out] = filterByRecentReport([rec], [{ pr: key(rec), reportedAt: daysAgo(10) }], 7, NOW);
    assert.equal(out.route, 'nudge-draft');
  });

  it('still nudges a draft the report did not flag', () => {
    const rec = idleDraft();
    const [out] = filterByRecentReport([rec], [{ pr: 'example-org/other#1', reportedAt: daysAgo(1) }], 7, NOW);
    assert.equal(out.route, 'nudge-draft');
  });

  it('uses the most recent report when a PR was flagged more than once', () => {
    const rec = idleDraft();
    const flagged = [
      { pr: key(rec), reportedAt: daysAgo(30) },
      { pr: key(rec), reportedAt: daysAgo(2) },
    ];
    assert.equal(filterByRecentReport([rec], flagged, 7, NOW)[0].route, 'skip');
  });

  it('leaves every other route alone', () => {
    const review = classify(githubRecord('unreviewed'), OPTIONS);
    const [out] = filterByRecentReport([review], [{ pr: key(review), reportedAt: daysAgo(1) }], 7, NOW);
    assert.equal(out.route, 'review');
  });

  it('does not change the input records and ignores unreadable timestamps', () => {
    const rec = idleDraft();
    const before = JSON.stringify(rec);
    const [out] = filterByRecentReport([rec], [{ pr: key(rec), reportedAt: 'not a date' }], 7, NOW);
    assert.equal(JSON.stringify(rec), before);
    assert.equal(out.route, 'nudge-draft');
  });

  it('treats a missing report as no report', () => {
    const rec = idleDraft();
    assert.equal(filterByRecentReport([rec], undefined, 7, NOW)[0].route, 'nudge-draft');
  });
});
