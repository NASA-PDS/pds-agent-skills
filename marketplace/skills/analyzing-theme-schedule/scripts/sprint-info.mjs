#!/usr/bin/env node
/**
 * sprint-info.mjs - Sprint calendar facts for schedule analysis.
 *
 * Usage:
 *   node sprint-info.mjs --today YYYY-MM-DD [--target YYYY-MM-DD] [--new-target YYYY-MM-DD] [--count N]
 *
 * Options:
 *   --today       Reference date (default: local date)
 *   --target      Current Target date of a theme; adds the sprint it falls in and sprints remaining
 *   --new-target  Proposed Target date; adds delayedSprints (sprint boundaries between --target and it)
 *   --count       How many upcoming sprint ends to list (default 6)
 *
 * Output: one JSON object on stdout. Dates are YYYY-MM-DD.
 * Security: reads only the bundled sprint schedule CSV; makes no network calls.
 */

import {
  SprintScheduleError,
  isValidIsoDate,
  nextSprintEnds,
  sprintContaining,
  sprintOnOrAfter,
  sprintsBetween,
  sprintsRemaining,
} from '../../shared-resources/sprint-schedule.mjs';

function parseArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      throw new SprintScheduleError(`Unexpected argument: ${arg}`);
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      flags[arg.slice(2)] = true;
    } else {
      flags[arg.slice(2)] = next;
      i++;
    }
  }
  return flags;
}

function localToday() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function requireDate(name, value) {
  if (typeof value !== 'string' || !isValidIsoDate(value)) {
    throw new SprintScheduleError(`--${name} must be a real calendar date, YYYY-MM-DD (got: ${value})`);
  }
  return value;
}

const brief = (s) => (s ? { period: s.period, increment: s.increment, start: s.start, end: s.end, notes: s.notes } : null);

function main() {
  const flags = parseArgs(process.argv.slice(2));
  const today = requireDate('today', flags.today ?? localToday());
  const count = flags.count ? Number.parseInt(flags.count, 10) : 6;
  if (!Number.isInteger(count) || count < 1) {
    throw new SprintScheduleError('--count must be a positive integer');
  }

  const out = {
    today,
    currentSprint: brief(sprintContaining(today)),
    nextSprintOnOrAfterToday: brief(sprintOnOrAfter(today)),
    upcomingSprintEnds: nextSprintEnds(today, count).map(brief),
  };

  if (flags.target) {
    const target = requireDate('target', flags.target);
    out.target = {
      date: target,
      sprint: brief(sprintOnOrAfter(target)),
      sprintsRemainingAfterToday: sprintsRemaining(today, target),
      overdue: target < today,
    };
    if (flags['new-target']) {
      const newTarget = requireDate('new-target', flags['new-target']);
      const newSprint = sprintOnOrAfter(newTarget);
      out.newTarget = {
        date: newTarget,
        sprint: brief(newSprint),
        isSprintEnd: newSprint?.end === newTarget,
        delayedSprints: sprintsBetween(target, newTarget),
      };
    }
  }

  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
}

try {
  main();
} catch (err) {
  if (err instanceof SprintScheduleError) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
  throw err;
}
