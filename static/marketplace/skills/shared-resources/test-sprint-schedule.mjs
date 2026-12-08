// Offline test for sprint-schedule.mjs. Run: node test-sprint-schedule.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  loadSchedule, buildCalendar, getCalendar, parseCsv, dayOfWeek, addDays,
  sprintOnOrAfter, sprintContaining, sprintEnd, sprintIndex, sprintsBetween,
  nextSprintEnds, sprintsRemaining, isValidIsoDate, SprintScheduleError,
} from './sprint-schedule.mjs';

test('parseCsv handles BOM, quoted commas, doubled quotes, CRLF', () => {
  const rows = parseCsv('﻿a,b\r\n"x, y","say ""hi"""\r\n');
  assert.deepEqual(rows, [['a', 'b'], ['x, y', 'say "hi"']]);
});

test('loadSchedule reads the CSV', () => {
  const rows = loadSchedule();
  assert.equal(rows.length, 22);
  assert.equal(rows[0].period, '19.4');
  assert.equal(rows[0].start, '2026-11-20');
  assert.equal(rows[0].end, '2026-12-10');
  assert.equal(rows[0].extrapolated, false);
  assert.equal(rows.filter((r) => r.type === 'Sprint').length, 17);
  assert.equal(rows.filter((r) => r.type === 'Planning week').length, 3);
  assert.equal(rows.filter((r) => r.type === 'Release week').length, 2);
  const quoted = rows.find((r) => r.period === '19.6');
  assert.match(quoted.notes, /Last sprint of 19\.A\. Context pack Jan 5; draft/);
});

test('release weeks are an overlay, not sprints', () => {
  const cal = getCalendar();
  assert.ok(!cal.some((s) => s.type !== 'Sprint'));
  assert.ok(!cal.some((s) => /release/i.test(s.period)));
  assert.equal(cal.releaseWeeks.length, 2);
  assert.equal(sprintContaining('2027-05-30').period, '20.2');
  assert.equal(sprintContaining('2027-06-03').period, '20.2');
});

test('lookups for CSV dates', () => {
  assert.equal(sprintContaining('2026-12-04').period, '19.4');
  assert.equal(sprintOnOrAfter('2026-12-04').period, '19.4');
  assert.equal(sprintOnOrAfter('2026-12-31').period, '19.5');
  assert.equal(sprintEnd('19.5'), '2026-12-31');
  assert.equal(sprintOnOrAfter('2027-04-18').period, '20.1');
  assert.equal(sprintContaining('2027-04-18'), null);
  assert.equal(sprintEnd('nope'), null);
  assert.equal(sprintIndex('nope'), -1);
});

test('backward extrapolation', () => {
  const s = sprintContaining('2026-11-19');
  assert.equal(s.period, '19.3');
  assert.equal(s.end, '2026-11-19');
  assert.equal(s.extrapolated, true);
  assert.equal(sprintEnd('19.3'), '2026-11-19');
  assert.equal(sprintEnd('19.1'), '2026-10-08');
  assert.equal(getCalendar()[0].start <= '2025-01-01' || getCalendar()[0].end >= '2025-01-01', true);
  assert.ok(sprintIndex('18.8') >= 0);
});

test('sprintsBetween', () => {
  assert.equal(sprintsBetween('2026-11-19', '2026-12-10'), 1);
  assert.equal(sprintsBetween('2026-12-10', '2026-11-19'), -1);
  assert.equal(sprintsBetween('2026-12-01', '2026-12-04'), 0);
  assert.equal(sprintsBetween('2027-04-17', '2027-04-18'), 0); // planning week -> 20.1 both
});

test('forward extrapolation', () => {
  assert.equal(sprintContaining('2027-12-03').period, '21.3');
  assert.equal(sprintContaining('2027-12-03').start, '2027-12-03');
  assert.equal(sprintContaining('2027-12-03').extrapolated, true);
  const cal = getCalendar();
  const s214 = cal[sprintIndex('21.4')];
  const s215 = cal[sprintIndex('21.5')];
  assert.equal(addDays(s214.end, 1), cal.planningWeeks.find((p) => p.start === addDays(s214.end, 1)).start);
  assert.equal(s215.start, addDays(s214.end, 8));
  const s218 = cal[sprintIndex('21.8')];
  const s221 = cal[sprintIndex('22.1')];
  assert.equal(s221.start, addDays(s218.end, 8));
  assert.ok(cal.planningWeeks.some((p) => p.start === addDays(s218.end, 1) && p.extrapolated));
  assert.equal(s221.increment, '22.A');
  assert.equal(s215.increment, '21.B');
  for (const s of cal) {
    assert.equal(dayOfWeek(s.start), 5, `${s.period} starts on Friday`);
    assert.equal(dayOfWeek(s.end), 4, `${s.period} ends on Thursday`);
  }
});

test('cadence has no gaps or overlaps except planning weeks', () => {
  const cal = getCalendar();
  const planningStarts = new Set(cal.planningWeeks.map((p) => p.start));
  for (let i = 1; i < cal.length; i++) {
    const gapStart = addDays(cal[i - 1].end, 1);
    if (gapStart === cal[i].start) continue;
    assert.ok(planningStarts.has(gapStart), `gap before ${cal[i].period} is a planning week`);
    assert.equal(addDays(gapStart, 7), cal[i].start);
  }
  assert.equal(new Set(cal.map((s) => s.period)).size, cal.length, 'unique periods');
});

test('buildCalendar honors the window', () => {
  const cal = buildCalendar(loadSchedule(), { fromDate: '2026-10-01', throughDate: '2028-01-31' });
  assert.ok(cal[0].start <= '2026-10-01' || cal[0].end >= '2026-10-01');
  assert.ok(cal[cal.length - 1].start <= '2028-01-31');
  assert.equal(cal.at(-1).extrapolated, true);
});

test('sprintsRemaining and nextSprintEnds', () => {
  assert.equal(sprintsRemaining('2026-12-04', '2026-12-31'), 2); // 19.4 end 12-10, 19.5 end 12-31
  assert.equal(sprintsRemaining('2026-12-10', '2026-12-31'), 1); // exclusive today
  assert.equal(sprintsRemaining('2026-12-31', '2026-12-31'), 0);
  const next = nextSprintEnds('2026-12-10', 3);
  assert.deepEqual(next.map((s) => s.period), ['19.5', '19.6', '19.7']);
  assert.equal(nextSprintEnds('2026-12-09', 1)[0].period, '19.4');
});

test('impossible calendar dates are rejected', () => {
  assert.equal(isValidIsoDate('2026-12-04'), true);
  assert.equal(isValidIsoDate('2026-02-31'), false);
  assert.equal(isValidIsoDate('2026-13-01'), false);
  assert.throws(() => addDays('2026-02-31', 1), SprintScheduleError);
});
