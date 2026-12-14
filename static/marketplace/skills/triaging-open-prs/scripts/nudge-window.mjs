// Skip draft nudges for PRs that the existing stale-PR report already flagged recently.
// Pure function: no I/O, no clock reads.

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * @param {Array<object>} records classified triage records (output of classify)
 * @param {Array<{pr: string, reportedAt: string}>} flagged PRs the stale-PR report flagged,
 *        where `pr` is "owner/repo#number" and `reportedAt` is an ISO timestamp
 * @param {number} windowDays a nudge is skipped when the PR was flagged within this many days
 * @param {number} now epoch milliseconds
 * @returns {Array<object>} new records; a `nudge-draft` flagged inside the window becomes `skip`
 */
export function filterByRecentReport(records, flagged, windowDays, now) {
  const lastReport = new Map();
  for (const f of flagged ?? []) {
    const at = Date.parse(f.reportedAt);
    if (Number.isNaN(at)) continue;
    if (!lastReport.has(f.pr) || at > lastReport.get(f.pr)) lastReport.set(f.pr, at);
  }
  return records.map((rec) => {
    if (rec.route !== 'nudge-draft') return rec;
    const at = lastReport.get(`${rec.repo}#${rec.number}`);
    if (at === undefined) return rec;
    const ageDays = Math.floor((now - at) / DAY_MS);
    if (ageDays >= windowDays) return rec;
    return {
      ...rec,
      route: 'skip',
      reasons: [...rec.reasons, `flagged by the stale-PR report ${ageDays} days ago, inside the ${windowDays}-day window`],
    };
  });
}
