/**
 * PDS EN sprint calendar
 *
 * Reads pds-sprint-schedule.csv (Period,Type,Increment,Start,End,Weeks,Notes) and models
 * the sprint cadence: 3-week Friday-to-Thursday sprints; increment A = sprints n.1-n.4,
 * a 1-week planning week, increment B = n.5-n.8, a 1-week planning week, then (n+1).1.
 * The calendar is extended past the last CSV sprint using that cadence and before the
 * first CSV sprint by stepping back 3-week sprints (planning weeks are not modeled
 * backward). Generated entries carry `extrapolated: true`.
 *
 * Release-week rows overlap the last sprint of an increment; they are an overlay and
 * are never treated as sprints. All date math is UTC; dates are 'YYYY-MM-DD' strings.
 *
 * Every function that needs the calendar builds it lazily for 2025-01-01..2032-12-31.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const DEFAULT_SCHEDULE_PATH = fileURLToPath(
  new URL('./pds-sprint-schedule.csv', import.meta.url)
);
export const DEFAULT_FROM_DATE = '2025-01-01';
export const DEFAULT_THROUGH_DATE = '2032-12-31';

const DAY_MS = 86400000;
const SPRINT_DAYS = 21;
const SPRINTS_PER_BUILD = 8;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export class SprintScheduleError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SprintScheduleError';
  }
}

// ---------- date helpers (UTC) ----------

const toMs = (iso) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) throw new SprintScheduleError(`Invalid date (expected YYYY-MM-DD): ${iso}`);
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  // Date.UTC normalizes impossible dates (2026-02-31 -> 2026-03-03); reject them
  if (new Date(ms).toISOString().slice(0, 10) !== iso) {
    throw new SprintScheduleError(`Invalid calendar date: ${iso}`);
  }
  return ms;
};

/** True when `iso` is a real calendar date written as YYYY-MM-DD. */
export const isValidIsoDate = (iso) => {
  try { toMs(iso); return true; } catch { return false; }
};
const fromMs = (ms) => new Date(ms).toISOString().slice(0, 10);
export const addDays = (iso, days) => fromMs(toMs(iso) + days * DAY_MS);
export const dayOfWeek = (iso) => new Date(toMs(iso)).getUTCDay(); // 0=Sun .. 5=Fri, 4=Thu

/** Parse 'Fri Nov 20, 2026' into 'YYYY-MM-DD'. */
export function parseCsvDate(text) {
  const m = /^(?:[A-Za-z]{3}\s+)?([A-Za-z]{3})\s+(\d{1,2}),\s*(\d{4})$/.exec(text.trim());
  const month = m ? MONTHS.indexOf(m[1]) : -1;
  if (month < 0) throw new SprintScheduleError(`Unparseable schedule date: "${text}"`);
  return fromMs(Date.UTC(Number(m[3]), month, Number(m[2])));
}

// ---------- CSV ----------

/** Minimal CSV parser: quoted fields, embedded commas, doubled quotes, CRLF. */
export function parseCsv(text) {
  const records = [];
  let row = [];
  let field = '';
  let quoted = false;
  const src = text.replace(/^﻿/, '');
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((f) => f !== '')) records.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((f) => f !== '')) records.push(row);
  return records;
}

/**
 * @param {string} [csvPath] defaults to pds-sprint-schedule.csv next to this module
 * @returns {{period:string,type:string,increment:string,start:string,end:string,weeks:number,notes:string,extrapolated:false}[]}
 */
export function loadSchedule(csvPath = DEFAULT_SCHEDULE_PATH) {
  const records = parseCsv(readFileSync(csvPath, 'utf8'));
  const [header, ...data] = records;
  const expected = ['Period', 'Type', 'Increment', 'Start', 'End', 'Weeks', 'Notes'];
  if (!header || expected.some((h, i) => (header[i] || '').trim() !== h)) {
    throw new SprintScheduleError(`Unexpected schedule header in ${csvPath}: ${header}`);
  }
  return data.map((r) => ({
    period: r[0].trim(),
    type: r[1].trim(),
    increment: (r[2] || '').trim(),
    start: parseCsvDate(r[3]),
    end: parseCsvDate(r[4]),
    weeks: Number(r[5]),
    notes: (r[6] || '').trim(),
    extrapolated: false,
  }));
}

// ---------- calendar ----------

const splitPeriod = (period) => {
  const m = /^(\d+)\.(\d+)$/.exec(period);
  if (!m) throw new SprintScheduleError(`Not a sprint period: ${period}`);
  return [Number(m[1]), Number(m[2])];
};
const incrementOf = (build, n) => `${build}.${n <= 4 ? 'A' : 'B'}`;

const sprintEntry = (build, n, start) => ({
  period: `${build}.${n}`,
  type: 'Sprint',
  increment: incrementOf(build, n),
  start,
  end: addDays(start, SPRINT_DAYS - 1),
  weeks: 3,
  notes: '',
  extrapolated: true,
});

const planningEntry = (start) => ({
  period: 'Planning week',
  type: 'Planning week',
  increment: '',
  start,
  end: addDays(start, 6),
  weeks: 1,
  notes: '',
  extrapolated: true,
});

/**
 * @param {object[]} rows output of loadSchedule
 * @param {{throughDate?: string, fromDate?: string}} [window]
 * @returns {object[]} sprints sorted by start, with `.planningWeeks` and `.releaseWeeks`
 *   arrays (sorted) attached as properties. Release weeks are overlays, never sprints.
 */
export function buildCalendar(rows, { throughDate = DEFAULT_THROUGH_DATE, fromDate = DEFAULT_FROM_DATE } = {}) {
  const byStart = (a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0);
  const sprints = rows.filter((r) => r.type === 'Sprint').map((r) => ({ ...r })).sort(byStart);
  const planningWeeks = rows.filter((r) => r.type === 'Planning week').map((r) => ({ ...r })).sort(byStart);
  const releaseWeeks = rows.filter((r) => r.type === 'Release week').map((r) => ({ ...r })).sort(byStart);
  if (sprints.length === 0) throw new SprintScheduleError('Schedule has no Sprint rows');

  // Forward
  const last = sprints[sprints.length - 1];
  let [build, n] = splitPeriod(last.period);
  let cursor = addDays(last.end, 1);
  while (cursor <= throughDate) {
    if (n === 4 || n === SPRINTS_PER_BUILD) {
      // Skip the planning week unless the CSV already supplies it.
      if (!planningWeeks.some((p) => p.start === cursor)) planningWeeks.push(planningEntry(cursor));
      cursor = addDays(cursor, 7);
    }
    if (n === SPRINTS_PER_BUILD) { build += 1; n = 1; } else n += 1;
    const s = sprintEntry(build, n, cursor);
    sprints.push(s);
    cursor = addDays(s.end, 1);
  }

  // Backward
  const first = sprints[0];
  [build, n] = splitPeriod(first.period);
  let end = addDays(first.start, -1);
  const before = [];
  while (end >= fromDate) {
    if (n === 1) { build -= 1; n = SPRINTS_PER_BUILD; } else n -= 1;
    const s = sprintEntry(build, n, addDays(end, -(SPRINT_DAYS - 1)));
    before.push(s);
    end = addDays(s.start, -1);
  }
  const all = [...before.reverse(), ...sprints];
  all.planningWeeks = planningWeeks.sort(byStart);
  all.releaseWeeks = releaseWeeks;
  return all;
}

let cached = null;
/** Default calendar (lazy, memoized). */
export function getCalendar() {
  if (!cached) cached = buildCalendar(loadSchedule());
  return cached;
}

// ---------- queries ----------

/** Sprint whose end >= date (the next sprint when date falls in a planning week), or null. */
export function sprintOnOrAfter(date) {
  return getCalendar().find((s) => s.end >= date) ?? null;
}

/** Sprint with start <= date <= end, or null. */
export function sprintContaining(date) {
  return getCalendar().find((s) => s.start <= date && date <= s.end) ?? null;
}

/** Index of the sprint in the calendar, or -1 if unknown. */
export function sprintIndex(period) {
  return getCalendar().findIndex((s) => s.period === period);
}

/** 'YYYY-MM-DD' end date of a sprint, or null if unknown. */
export function sprintEnd(period) {
  const s = getCalendar()[sprintIndex(period)];
  return s ? s.end : null;
}

/**
 * Sprint boundaries between the sprint on-or-after oldDate and the one on-or-after newDate.
 * Negative when newDate is earlier. Returns null if either date is outside the calendar.
 */
export function sprintsBetween(oldDate, newDate) {
  const a = sprintOnOrAfter(oldDate);
  const b = sprintOnOrAfter(newDate);
  if (!a || !b) return null;
  return sprintIndex(b.period) - sprintIndex(a.period);
}

/** The next n sprints whose end is strictly after afterDate. */
export function nextSprintEnds(afterDate, n) {
  return getCalendar().filter((s) => s.end > afterDate).slice(0, n);
}

/** Number of sprint ends in (today, targetDate]. */
export function sprintsRemaining(today, targetDate) {
  return getCalendar().filter((s) => s.end > today && s.end <= targetDate).length;
}
