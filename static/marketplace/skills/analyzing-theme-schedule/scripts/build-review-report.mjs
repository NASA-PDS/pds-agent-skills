#!/usr/bin/env node
/**
 * build-review-report.mjs - Merge per-theme verdict files with collector data and write the review report.
 *
 * Usage:
 *   node build-review-report.mjs <collector.json> <verdicts-dir> [output-dir]
 *
 * Arguments:
 *   collector.json  Output of collecting-theme-status
 *   verdicts-dir    Directory of *.json verdict files, one per theme
 *   output-dir      Where to write the outputs (default: current directory)
 *
 * Output (in output-dir):
 *   theme-verdicts-<project>-<today>.json  Merged verdicts joined with collector fields
 *   theme-review-<project>-<today>.md      Scannable report
 *
 * Validation problems in verdict files are warnings on stderr and never fail the run.
 * Verdict files whose theme is not in the collector are reported and skipped.
 * Analyzable collector themes (in-scope, or undated with a closed sub-issue) that have no
 * verdict are listed in the report and on stderr, and the process exits with code 2.
 * Security: reads local files only; makes no network calls.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export class ReviewReportError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ReviewReportError';
  }
}

export const VERDICTS = ['complete', 'overdue', 'at-risk', 'on-schedule', 'needs-dates', 'needs-human'];
const DECISION_ORDER = ['overdue', 'at-risk', 'needs-dates', 'needs-human'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function parseArgs(argv) {
  const positional = [];
  for (const arg of argv) {
    if (arg.startsWith('--')) {
      throw new ReviewReportError(`Unknown option: ${arg}`);
    }
    positional.push(arg);
  }
  if (positional.length < 2 || positional.length > 3) {
    throw new ReviewReportError('Usage: node build-review-report.mjs <collector.json> <verdicts-dir> [output-dir]');
  }
  return { collectorPath: positional[0], verdictsDir: positional[1], outputDir: positional[2] ?? process.cwd() };
}

function localToday() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err instanceof SyntaxError || err.code === 'ENOENT' || err.code === 'EISDIR') {
      throw new ReviewReportError(`Cannot read JSON ${file}: ${err.message}`);
    }
    throw err;
  }
}

const themeKey = (repo, number) => `${repo}#${number}`;

/** Returns a list of warning strings for one verdict object. */
export function validateVerdict(v, label) {
  const warnings = [];
  if (!VERDICTS.includes(v.verdict)) {
    warnings.push(`${label}: unknown verdict "${v.verdict}"`);
  }
  const d = v.suggestedTargetDate;
  if (d !== null && d !== undefined && !(typeof d === 'string' && DATE_RE.test(d))) {
    warnings.push(`${label}: suggestedTargetDate must be YYYY-MM-DD or null (got: ${JSON.stringify(d)})`);
  }
  const n = v.suggestedDelayedSprints;
  if (n !== null && n !== undefined && !Number.isInteger(n)) {
    warnings.push(`${label}: suggestedDelayedSprints must be an integer or null (got: ${JSON.stringify(n)})`);
  }
  return warnings;
}

/**
 * Join verdicts to collector themes.
 * Returns { merged, unmatched, warnings }.
 */
export function mergeVerdicts(collector, verdictEntries) {
  const themes = new Map((collector.themes ?? []).map((t) => [themeKey(t.repo, t.number), t]));
  const merged = [];
  const unmatched = [];
  const warnings = [];
  for (const { file, verdict } of verdictEntries) {
    const t = verdict?.theme;
    if (!t || !t.repo || t.number === undefined) {
      warnings.push(`${file}: missing theme.repo or theme.number; skipped`);
      unmatched.push(file);
      continue;
    }
    warnings.push(...validateVerdict(verdict, file));
    const c = themes.get(themeKey(t.repo, t.number));
    if (!c) {
      unmatched.push(file);
      continue;
    }
    merged.push({
      ...verdict,
      startDate: c.startDate ?? null,
      targetDate: c.targetDate ?? null,
      assignees: c.assignees ?? [],
      daysToTarget: c.daysToTarget ?? null,
      bucket: c.bucket,
      subIssueSummary: c.subIssueSummary ?? null,
    });
  }
  return { merged, unmatched, warnings };
}

function decisionSort(a, b) {
  const ra = DECISION_ORDER.indexOf(a.verdict);
  const rb = DECISION_ORDER.indexOf(b.verdict);
  if (ra !== rb) return ra - rb;
  // Most overdue first: smallest daysToTarget; missing last.
  const da = a.daysToTarget ?? Number.POSITIVE_INFINITY;
  const db = b.daysToTarget ?? Number.POSITIVE_INFINITY;
  if (da !== db) return da - db;
  return a.theme.number - b.theme.number;
}

const link = (t) => `[${t.repo}#${t.number}](${t.url})`;
const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
const assigneeText = (m) => (m.assignees?.length ? m.assignees.map((a) => `@${a}`).join(', ') : 'unassigned');
const doneTotal = (m) => (m.subIssueSummary ? `${m.subIssueSummary.completed}/${m.subIssueSummary.total}` : 'n/a');
const suggestion = (m) => {
  if (!m.suggestedTargetDate) return '-';
  const n = m.suggestedDelayedSprints;
  return Number.isInteger(n) ? `${m.suggestedTargetDate} (+${n} sprint${n === 1 ? '' : 's'})` : m.suggestedTargetDate;
};

function notAnalyzed(collector) {
  const themes = collector.themes ?? [];
  return {
    notStarted: themes.filter((t) => t.bucket === 'not-started'),
    undated: themes.filter((t) => t.bucket === 'missing-start-date' && !((t.subIssueSummary?.completed ?? 0) >= 1)),
  };
}

/** Collector themes that should have a verdict (in scope, or undated with a closed sub-issue) but have none. */
export function findMissingVerdicts(collector, merged) {
  const have = new Set(merged.map((m) => themeKey(m.theme.repo, m.theme.number)));
  return (collector.themes ?? []).filter((t) => {
    const analyzable = t.bucket === 'in-scope' || (t.bucket === 'missing-start-date' && (t.subIssueSummary?.completed ?? 0) >= 1);
    return analyzable && !have.has(themeKey(t.repo, t.number));
  });
}

function nameList(themes) {
  return themes.map((t) => `[${t.repo}#${t.number}](${t.url})`).join(', ');
}

export function buildMarkdown(collector, merged, unmatched, projectLabel, today, missing = []) {
  const meta = collector.exportMetadata?.project ?? {};
  const lines = [];
  const title = meta.title ? `${meta.title} ` : '';
  lines.push(`# ${title}Release Theme Review - ${today}`, '');
  if (meta.url) lines.push(`Project: [${meta.title ?? projectLabel}](${meta.url})`, '');

  // 1. At a Glance
  const counts = Object.fromEntries(VERDICTS.map((v) => [v, 0]));
  let other = 0;
  for (const m of merged) {
    if (m.verdict in counts) counts[m.verdict]++;
    else other++;
  }
  lines.push('## At a Glance', '', '| Verdict | Themes |', '|---|---|');
  for (const v of VERDICTS) lines.push(`| ${v} | ${counts[v]} |`);
  if (other) lines.push(`| unknown verdict | ${other} |`);
  lines.push('');
  const { notStarted, undated } = notAnalyzed(collector);
  lines.push(
    `Not analyzed: not-started ${notStarted.length}${notStarted.length ? ` (${nameList(notStarted)})` : ''}; ` +
      `undated with no closed sub-issue ${undated.length}${undated.length ? ` (${nameList(undated)})` : ''}.`,
    '',
  );
  if (unmatched.length) {
    lines.push(`Verdict files with no matching theme: ${unmatched.map((f) => `\`${f}\``).join(', ')}.`, '');
  }
  if (missing.length) {
    lines.push(`**WARNING: ${missing.length} theme(s) that should have been analyzed have no verdict file and are NOT in this report:** ${nameList(missing)}.`, '');
  }

  // 2. Needs your decision
  const decisions = merged.filter((m) => DECISION_ORDER.includes(m.verdict)).sort(decisionSort);
  lines.push('## Needs your decision', '');
  if (decisions.length === 0) {
    lines.push('None.', '');
  } else {
    lines.push(
      '| Theme | Assignee | Start / Target | Done | Verdict | Suggested new Target |',
      '|---|---|---|---|---|---|',
    );
    for (const m of decisions) {
      lines.push(
        `| ${cell(`[${m.theme.title || m.theme.repo + '#' + m.theme.number}](${m.theme.url})`)} | ${cell(assigneeText(m))} | ` +
          `${m.startDate ?? '-'} / ${m.targetDate ?? '-'} | ${doneTotal(m)} | ${m.verdict} (${cell(m.confidence ?? '?')}) | ${suggestion(m)} |`,
      );
    }
    lines.push('');
  }

  // 3. Ready to close
  const complete = merged.filter((m) => m.verdict === 'complete').sort((a, b) => a.theme.number - b.theme.number);
  lines.push('## Ready to close', '');
  if (complete.length === 0) lines.push('None.', '');
  else {
    for (const m of complete) lines.push(`- ${link(m.theme)} ${m.theme.title ?? ''} (${doneTotal(m)} closed)`.trimEnd());
    lines.push('');
  }

  // 4. On schedule
  const onSchedule = merged.filter((m) => m.verdict === 'on-schedule').sort(decisionSort);
  lines.push('## On schedule', '');
  if (onSchedule.length === 0) lines.push('None.', '');
  else {
    for (const m of onSchedule) {
      lines.push(`- ${link(m.theme)} ${m.theme.title ?? ''} - ${doneTotal(m)} done, Target ${m.targetDate ?? '-'}`);
    }
    lines.push('');
  }

  // 5. Detail
  if (decisions.length) {
    lines.push('## Detail', '');
    for (const m of decisions) {
      lines.push(`### ${link(m.theme)} ${m.theme.title ?? ''}`.trimEnd(), '');
      lines.push(`- Verdict: ${m.verdict} (${m.confidence ?? '?'})`);
      if (m.progress) lines.push(`- Progress: ${m.progress}`);
      if (m.targetRange) lines.push(`- Target range: ${m.targetRange}`);
      for (const e of m.evidence ?? []) lines.push(`- Evidence: ${e}`);
      if (m.openSubIssues?.length) {
        lines.push('- Open sub-issues:');
        for (const s of m.openSubIssues) {
          const prs = (s.pullRequests ?? []).map((p) => `[${p.class}](${p.url})`).join(', ');
          const parts = [
            s.assignee ? `@${s.assignee}` : 'unassigned',
            Number.isInteger(s.daysSinceUpdate) ? `${s.daysSinceUpdate}d since update` : null,
            s.projectStatus || null,
            prs ? `PRs: ${prs}` : null,
          ].filter(Boolean);
          lines.push(`  - [${s.title}](${s.url}) - ${parts.join('; ')}`);
        }
      }
      if (m.closeness) lines.push(`- Closeness: ${m.closeness}`);
      for (const q of m.humanQuestions ?? []) lines.push(`- Question: ${q}`);
      lines.push('');
    }
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

export function run(collectorPath, verdictsDir, outputDir, today) {
  const collector = readJson(collectorPath);
  if (!Array.isArray(collector.themes)) {
    throw new ReviewReportError(`${collectorPath} has no "themes" array`);
  }
  let files;
  try {
    files = fs.readdirSync(verdictsDir).filter((f) => f.endsWith('.json')).sort();
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') {
      throw new ReviewReportError(`Cannot read verdicts directory ${verdictsDir}: ${err.message}`);
    }
    throw err;
  }
  const entries = files.map((f) => ({ file: f, verdict: readJson(path.join(verdictsDir, f)) }));
  const { merged, unmatched, warnings } = mergeVerdicts(collector, entries);

  const proj = collector.exportMetadata?.project ?? {};
  const projectLabel = String(proj.number ?? proj.title ?? 'project').replace(/[^A-Za-z0-9._-]/g, '_');
  const day = today ?? collector.exportMetadata?.today ?? localToday();

  fs.mkdirSync(outputDir, { recursive: true });
  const jsonPath = path.join(outputDir, `theme-verdicts-${projectLabel}-${day}.json`);
  const mdPath = path.join(outputDir, `theme-review-${projectLabel}-${day}.md`);
  fs.writeFileSync(jsonPath, `${JSON.stringify(merged, null, 2)}\n`);
  const missing = findMissingVerdicts(collector, merged);
  fs.writeFileSync(mdPath, buildMarkdown(collector, merged, unmatched, projectLabel, day, missing));
  return { jsonPath, mdPath, merged, unmatched, warnings, missing };
}

function main() {
  const { collectorPath, verdictsDir, outputDir } = parseArgs(process.argv.slice(2));
  const result = run(collectorPath, verdictsDir, outputDir);
  for (const w of result.warnings) console.error(`Warning: ${w}`);
  for (const u of result.unmatched) console.error(`Unmatched verdict file (theme not in collector): ${u}`);
  for (const t of result.missing) console.error(`MISSING verdict for ${t.repo}#${t.number}: no verdict file was written for this theme`);
  console.log(`Wrote ${result.jsonPath}`);
  console.log(`Wrote ${result.mdPath}`);
  if (result.missing.length) process.exitCode = 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    if (err instanceof ReviewReportError) {
      console.error(`Error: ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
}
