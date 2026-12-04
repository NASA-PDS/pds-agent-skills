#!/usr/bin/env node
/**
 * build-comments.mjs - Fill commentBody in decisions.json from the user's decisions.
 *
 * Usage:
 *   node build-comments.mjs <decisions.json> [--style full|short] [--out <file>]
 *
 * Options:
 *   --style  full (default): header + "Why was the task delayed?" / "What is the impact of the delay?" sections
 *            short: one or two sentences, like earlier one-line status comments
 *   --out    Write the result here (default: overwrite the input file)
 *
 * Rules (per decision with a comment action):
 *   - delayedSprints > 0            -> delayed comment using `why` and `impact`
 *   - otherwise                     -> "📆 MM/YYYY status: <statusText or default>"
 *   - missing why/impact on a delay -> "[HUMAN: ...]" placeholder (blocks posting)
 *   - approved is always set to false; actions and dates are never changed
 * Skips decisions whose action is skip or set-dates (commentBody stays null).
 *
 * Output: updated JSON plus a summary on stdout. Makes no network calls.
 */

import { readFileSync, writeFileSync } from 'node:fs';

class BuildError extends Error {}

const COMMENT_ACTIONS = new Set(['comment', 'comment+close', 'comment+retarget']);
const DEFAULT_TEXT = {
  comment: 'In work on schedule.',
  'comment+retarget': 'In work on schedule.',
  'comment+close': 'All sub-tasks completed. Closing this theme.',
};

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

const sprints = (n) => `${n} sprint${n === 1 ? '' : 's'}`;

export function buildBody(decision, statusMonth, style = 'full') {
  const head = `📆 ${statusMonth} status:`;
  const delayed = Number.isInteger(decision.delayedSprints) && decision.delayedSprints > 0;
  if (!delayed) {
    return `${head} ${decision.statusText || DEFAULT_TEXT[decision.action]}`;
  }
  const why = decision.why || '[HUMAN: why was the task delayed?]';
  const impact = decision.impact || '[HUMAN: what is the impact of the delay?]';
  const title = `${head} Task is delayed ${sprints(decision.delayedSprints)}.`;
  if (style === 'short') return `${title} ${why} ${impact}`;
  return `${title}\n\n**Why was the task delayed?**\n${why}\n\n**What is the impact of the delay?**\n${impact}`;
}

export function buildAll(file, style = 'full') {
  if (!/^\d{2}\/\d{4}$/.test(file.statusMonth ?? '')) throw new BuildError('statusMonth must be MM/YYYY');
  const summary = [];
  for (const d of file.decisions ?? []) {
    d.approved = false;
    if (!COMMENT_ACTIONS.has(d.action)) {
      d.commentBody = null;
      summary.push({ theme: d.theme, action: d.action, placeholders: 0 });
      continue;
    }
    d.commentBody = buildBody(d, file.statusMonth, style);
    summary.push({ theme: d.theme, action: d.action, placeholders: (d.commentBody.match(/\[HUMAN/g) ?? []).length });
  }
  return summary;
}

function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  if (positional.length < 1) throw new BuildError('Usage: node build-comments.mjs <decisions.json> [--style full|short] [--out file]');
  const style = flags.style === 'short' ? 'short' : 'full';
  if (flags.style && !['full', 'short'].includes(flags.style)) throw new BuildError('--style must be full or short');
  const file = JSON.parse(readFileSync(positional[0], 'utf8'));
  const summary = buildAll(file, style);
  const out = typeof flags.out === 'string' ? flags.out : positional[0];
  writeFileSync(out, `${JSON.stringify(file, null, 2)}\n`);
  for (const s of summary) console.log(`${s.theme.padEnd(48)} ${s.action.padEnd(18)} ${s.placeholders ? `${s.placeholders} placeholder(s)` : 'ready'}`);
  console.log(`Wrote ${out} (${summary.length} decisions, style ${style}, none approved)`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    main();
  } catch (err) {
    if (err instanceof BuildError) {
      console.error(`Error: ${err.message}`);
      process.exit(1);
    }
    console.error('Fatal error:', err);
    process.exit(1);
  }
}
