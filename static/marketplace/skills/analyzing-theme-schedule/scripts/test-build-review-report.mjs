#!/usr/bin/env node
/**
 * test-build-review-report.mjs - Offline tests for build-review-report.mjs.
 *
 * Usage: node --test test-build-review-report.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run, validateVerdict } from './build-review-report.mjs';

const mkTheme = (number, extra = {}) => ({
  number,
  repo: 'NASA-PDS/r',
  title: `Theme ${number}`,
  url: `https://github.com/NASA-PDS/r/issues/${number}`,
  assignees: ['alice'],
  startDate: '2026-09-01',
  targetDate: '2026-11-01',
  bucket: 'in-scope',
  daysToTarget: 10,
  subIssueSummary: { total: 4, completed: 1, open: 3 },
  ...extra,
});

const collector = {
  exportMetadata: { project: { number: 34, title: 'B19', url: 'https://example.test/p' }, today: '2026-12-04' },
  themes: [
    mkTheme(1, { daysToTarget: -5 }),
    mkTheme(2, { daysToTarget: -30, assignees: [] }),
    mkTheme(3),
    mkTheme(4),
    mkTheme(5, { startDate: null, bucket: 'missing-start-date' }),
    mkTheme(6),
    mkTheme(7, { bucket: 'not-started' }),
    mkTheme(8, { bucket: 'missing-start-date', subIssueSummary: { total: 2, completed: 0, open: 2 } }),
    mkTheme(9, { bucket: 'missing-start-date', subIssueSummary: { total: 2, completed: 1, open: 1 } }),
  ],
};

const verdict = (number, v, extra = {}) => ({
  theme: { repo: 'NASA-PDS/r', number, title: `Theme ${number}`, url: `https://github.com/NASA-PDS/r/issues/${number}` },
  verdict: v,
  confidence: 'medium',
  progress: 'p',
  evidence: [`evidence ${number}`],
  openSubIssues: [
    {
      title: `sub ${number}`,
      url: `https://github.com/NASA-PDS/r/issues/${number}0`,
      assignee: 'bob',
      daysSinceUpdate: 12,
      projectStatus: 'In Progress',
      pullRequests: [{ url: `https://github.com/NASA-PDS/r/pull/${number}`, class: 'needs-review' }],
    },
  ],
  closeness: `close ${number}`,
  suggestedTargetDate: null,
  suggestedDelayedSprints: null,
  humanQuestions: [`question ${number}`],
  ...extra,
});

function setup(verdicts) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brr-'));
  const vdir = path.join(dir, 'verdicts');
  const out = path.join(dir, 'out');
  fs.mkdirSync(vdir);
  const cpath = path.join(dir, 'collector.json');
  fs.writeFileSync(cpath, JSON.stringify(collector));
  verdicts.forEach((v, i) => fs.writeFileSync(path.join(vdir, `v${i}.json`), JSON.stringify(v)));
  return { cpath, vdir, out };
}

const allVerdicts = () => [
  verdict(1, 'overdue', { suggestedTargetDate: '2027-01-14', suggestedDelayedSprints: 2 }),
  verdict(2, 'overdue'),
  verdict(3, 'on-schedule'),
  verdict(4, 'complete'),
  verdict(5, 'needs-dates', { suggestedTargetDate: '2027-02-04', suggestedDelayedSprints: 1 }),
  verdict(6, 'at-risk'),
  verdict(9, 'needs-human'),
];

test('orders decisions overdue > at-risk > needs-dates > needs-human, most overdue first', () => {
  const { cpath, vdir, out } = setup(allVerdicts());
  const r = run(cpath, vdir, out, '2026-12-04');
  const md = fs.readFileSync(r.mdPath, 'utf8');
  const table = md.split('## Needs your decision')[1].split('## Ready to close')[0];
  const order = [2, 1, 6, 5, 9].map((n) => table.indexOf(`issues/${n})`));
  assert.ok(order.every((i) => i > -1), 'all rows present');
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.match(table, /2027-01-14 \(\+2 sprints\)/);
  assert.match(table, /2027-02-04 \(\+1 sprint\)/);
  assert.match(table, /unassigned/);
});

test('counts per verdict and not-analyzed line', () => {
  const { cpath, vdir, out } = setup(allVerdicts());
  const r = run(cpath, vdir, out, '2026-12-04');
  const md = fs.readFileSync(r.mdPath, 'utf8');
  assert.match(md, /\| overdue \| 2 \|/);
  assert.match(md, /\| complete \| 1 \|/);
  assert.match(md, /\| on-schedule \| 1 \|/);
  assert.match(md, /\| needs-human \| 1 \|/);
  assert.match(md, /not-started 1/);
  assert.match(md, /undated with no closed sub-issue 1/);
  assert.match(md, /## Ready to close\n\n- \[NASA-PDS\/r#4\]/);
  assert.match(md, /## On schedule\n\n- \[NASA-PDS\/r#3\]/);
  assert.match(md, /### \[NASA-PDS\/r#1\]/);
  assert.doesNotMatch(md, /### \[NASA-PDS\/r#3\]/);
  assert.match(md, /Question: question 1/);
  assert.match(md, /needs-review\]\(https:\/\/github.com\/NASA-PDS\/r\/pull\/1\)/);
  assert.ok(path.basename(r.mdPath) === 'theme-review-34-2026-12-04.md');
});

test('joins collector fields into merged JSON', () => {
  const { cpath, vdir, out } = setup(allVerdicts());
  const r = run(cpath, vdir, out, '2026-12-04');
  const merged = JSON.parse(fs.readFileSync(r.jsonPath, 'utf8'));
  assert.equal(merged.length, 7);
  const m = merged.find((x) => x.theme.number === 1);
  assert.equal(m.startDate, '2026-09-01');
  assert.equal(m.targetDate, '2026-11-01');
  assert.deepEqual(m.assignees, ['alice']);
  assert.equal(m.subIssueSummary.total, 4);
  assert.equal(path.basename(r.jsonPath), 'theme-verdicts-34-2026-12-04.json');
});

test('validation warnings do not fail', () => {
  const w = validateVerdict(
    verdict(1, 'bogus', { suggestedTargetDate: '12/04/2026', suggestedDelayedSprints: 1.5 }),
    'f.json',
  );
  assert.equal(w.length, 3);
  assert.match(w.join('\n'), /unknown verdict/);
  assert.match(w.join('\n'), /suggestedTargetDate/);
  assert.match(w.join('\n'), /suggestedDelayedSprints/);
  assert.deepEqual(validateVerdict(verdict(1, 'overdue'), 'f'), []);

  const { cpath, vdir, out } = setup([verdict(1, 'bogus', { suggestedDelayedSprints: 'two' })]);
  const r = run(cpath, vdir, out, '2026-12-04');
  assert.equal(r.warnings.length, 2);
  assert.equal(r.merged.length, 1);
});

test('unmatched theme is reported, not fatal', () => {
  const stray = verdict(999, 'overdue');
  const { cpath, vdir, out } = setup([verdict(1, 'overdue'), stray]);
  const r = run(cpath, vdir, out, '2026-12-04');
  assert.deepEqual(r.unmatched, ['v1.json']);
  assert.equal(r.merged.length, 1);
  assert.match(fs.readFileSync(r.mdPath, 'utf8'), /no matching theme: `v1.json`/);
});

test('analyzable themes with no verdict file are reported as missing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verdicts-'));
  const collectorPath = path.join(dir, 'collector.json');
  fs.writeFileSync(collectorPath, JSON.stringify(collector));
  const verdictsDir = path.join(dir, 'v');
  fs.mkdirSync(verdictsDir);
  const result = run(collectorPath, verdictsDir, path.join(dir, 'out'), '2026-12-04');
  // in-scope themes 1,2,3,4,6 plus undated themes 5 and 9 (each has a closed sub-issue); not-started and undated-no-closed (7, 8) are excluded
  assert.deepEqual(result.missing.map((t) => t.number).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 9]);
  assert.match(fs.readFileSync(result.mdPath, 'utf8'), /have no verdict file/);
});
