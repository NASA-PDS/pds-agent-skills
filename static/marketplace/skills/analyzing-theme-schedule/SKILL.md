---
name: analyzing-theme-schedule
description: Review collected PDS Release Theme data and give a first-pass schedule verdict for each theme (complete, on schedule, at risk, overdue, needs human), with evidence, pull request insight, direct links, and a suggested new Target date on a sprint boundary. Read-only. Use after collecting-theme-status, or when the user asks whether release themes will hit their Target dates or how close open work is to finishing.
---

# Analyzing Theme Schedule

Takes the JSON from `collecting-theme-status` and produces a short first-pass report that a human can act on. This skill only reads and reports. It never writes to GitHub.

## Prerequisites

- Output file from `collecting-theme-status`
- Node.js v18+ (for the sprint calendar helper)

## Execution Steps

### Step 1: Load the collected data

Ask for the path to the collector JSON (and an output directory for the report). Analyze:

- every theme with `bucket == "in-scope"`, and
- every theme with `bucket == "missing-start-date"` that has **at least one closed sub-issue** (`subIssueSummary.completed >= 1`). Work has started but the theme was never scheduled, so it is either finished or needs Start and Target dates.

List all other themes by name in the report (`not-started`, and `missing-start-date` with no closed sub-issues) so nothing is hidden.

### Step 2: Get sprint context

The sprint calendar lives in `shared-resources/pds-sprint-schedule.csv` and is extended automatically past the last CSV row using the same cadence (3-week Fri-Thu sprints; 4 sprints per increment; 1-week planning week between increments). Use the helper for date math instead of computing it yourself:

```bash
cd <skill-directory>
node scripts/sprint-info.mjs --today <YYYY-MM-DD> [--target <YYYY-MM-DD>] [--count 6]
```

It prints the current sprint, the sprint containing the target date, the number of sprints left before the target, and the next sprint end dates (the only valid choices for a new Target date).

### Step 3: Judge each theme (fan out one subagent per theme)

Launch one subagent per in-scope theme, in parallel batches of at most 8. Give each subagent only that theme's JSON object, the sprint-info output, and the rubric below. Each returns one JSON verdict (schema below). Do not let a subagent write to GitHub.

**Verdict rubric**

| Verdict | When |
|---|---|
| `complete` | Sub-issue tree has at least one item and none are open. If some were closed as not planned, say so. |
| `on-schedule` | Open work remains, `daysToTarget >= 0`, and progress is not behind the elapsed share of the schedule by more than 15 points. |
| `at-risk` | Not yet late, but any of: behind elapsed time by more than 15 points; one sprint or less remains with more than 25% of sub-issues open; open sub-issues are Blocked, unassigned, or untouched for 30+ days; no open sub-issue is in the current sprint. |
| `overdue` | `daysToTarget < 0` and open sub-issues remain. |
| `needs-human` | No sub-issues, no Target date, inaccessible sub-issues, or a prior status comment for this month that disagrees with the data. |
| `needs-dates` | Only for a theme with no Start date and at least one closed sub-issue, where open work remains. Recommend a Start date and a Target date (a sprint end). If every sub-issue is closed, use `complete` instead. |

Elapsed share is `daysSinceStart / (daysSinceStart + daysToTarget)`. Completion share is `subIssueSummary.percentCompleted`. A verdict is a recommendation; say how confident you are.

**Pull request insight** (for each open sub-issue with linked pull requests), classify each PR:

| Class | Meaning |
|---|---|
| `ready-to-merge` | Open, not draft, review decision `APPROVED`, checks `SUCCESS`, not conflicting |
| `needs-review` | Open, not draft, no approval yet |
| `changes-requested` | Review decision `CHANGES_REQUESTED` |
| `failing-checks` | Check rollup `FAILURE` or `ERROR` |
| `conflicts` | `mergeable == CONFLICTING` |
| `draft` | Draft PR |
| `stale` | No update for 30+ days |
| `merged-open-issue` | PR merged but the issue is still open: likely just needs closing |

Say whether open PRs put the theme close to closing ("2 of 2 open sub-issues have approved PRs with passing checks").

**Suggested new Target date (only for `overdue`, `at-risk` and `needs-dates`)**

1. Estimate the sprints needed for the open sub-issues from how many were closed in recent sprints. If there is no usable history, say so and give a range.
2. Choose from the sprint-end dates returned by `sprint-info.mjs`. A Target date is always a sprint end (Thursday).
3. Report `delayedSprints` as the number of sprint boundaries between the old and new Target date.
4. Present it as a suggestion with the reasoning. The user decides.

**Verdict schema**

```json
{
  "theme": { "repo": "NASA-PDS/repo", "number": 0, "title": "", "url": "" },
  "verdict": "overdue",
  "confidence": "medium",
  "progress": "6 of 7 sub-issues closed (85%); 77 days elapsed, 15 days past Target",
  "evidence": ["short factual bullets"],
  "openSubIssues": [{ "title": "", "url": "", "assignee": "", "daysSinceUpdate": 0, "projectStatus": "", "pullRequests": [{ "url": "", "class": "needs-review" }] }],
  "closeness": "one sentence on how near the theme is to closing",
  "suggestedTargetDate": "YYYY-MM-DD or null",
  "suggestedDelayedSprints": 0,
  "humanQuestions": ["what only a person can answer, such as resourcing or customer impact"]
}
```

### Step 4: Write the report

Write `theme-review-<project>-<date>.md` and `theme-verdicts-<project>-<date>.json` into the output directory.

The report is short and scannable:
1. **At a Glance** table: counts per verdict, plus the not-started and missing-date lists.
2. **Needs your decision first**: overdue, at-risk, needs-dates, and needs-human themes, most overdue first. One row each: theme link, assignee, Start/Target, done/total, verdict, suggested new Target date.
3. **Ready to close**: `complete` themes, and themes whose open work all has ready-to-merge PRs.
4. **On schedule**: one line each.
5. **Per-theme detail** for the first two groups only: 3-6 evidence bullets and direct links to open sub-issues and PRs.

Keep each theme to what a person needs to decide. No narratives.

### Step 5: Hand back to the user

Summarize in a few lines, point to the report, and ask which themes to draft comments for. Offer `drafting-theme-status-comments`.

## Rules

- Read-only: never comment, close, edit fields, or change labels.
- Never invent causes. Resource, customer, and impact explanations are for the human; list them as `humanQuestions`.
- Cite links for every claim about an issue or pull request.
