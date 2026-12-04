---
name: collecting-theme-status
description: Collect the data needed to status PDS Release Themes on a GitHub Project (v2) roadmap - open themes, Start/Target date issue fields, the full sub-issue tree, linked pull requests, and prior status comments. Read-only. Use when the user wants to review or status the current build's release themes, check theme progress against Target dates, or start the monthly schedule review.
---

# Collecting Theme Status

Gathers everything needed to judge the schedule of each open Release Theme on one GitHub Project (for example the current build's project). This skill only reads from GitHub. It never comments, edits, or closes anything.

## Prerequisites

- Node.js v18+
- `GITHUB_TOKEN` with read access to the NASA-PDS organization projects and repositories. Quickest: `export GITHUB_TOKEN=$(gh auth token)`. The token needs the `read:project` scope; if missing, run `gh auth refresh -s read:project`.

## Workflow Position

```
collecting-theme-status  ->  analyzing-theme-schedule  ->  drafting-theme-status-comments  ->  posting-theme-status-comments
(this skill: JSON)           (verdict + report)            (comment drafts)                     (writes to GitHub, approval only)
```

## Execution Steps

### Step 0: Ask for the project and output directory

1. Ask which project to review. If the user says "current build", find it:
   ```bash
   gh project list --owner NASA-PDS --format json --jq '.projects[] | select(.title | test("^B[0-9]+")) | {number, title}'
   ```
   Propose the highest-numbered build title and confirm it with the user.
2. Ask for the output directory (`OUTPUT_DIR`). Never write output inside the skill's own directory.
3. Ask for "today" only if the user is statusing for a different date; otherwise use the local date.

### Step 1: Check the token

```bash
echo "${GITHUB_TOKEN:+set}"
```

If it prints nothing, tell the user to run `export GITHUB_TOKEN=$(gh auth token)`.

### Step 2: Run the collector

```bash
cd <skill-directory>
node scripts/collect-theme-status.mjs <project-number> "$OUTPUT_DIR/theme-status-<project-number>.json" [--today YYYY-MM-DD] [--max-depth 3]
```

| Option | Meaning |
|---|---|
| `<project-number>` | Project number in the NASA-PDS organization (for example `34`) |
| `--owner` | Organization (default `NASA-PDS`) |
| `--today` | Reference date, `YYYY-MM-DD` (default: local date) |
| `--max-depth` | How many sub-issue levels to follow (default 3) |

### Step 3: Show the summary

Report the counts from `exportMetadata.counts` and call out:
- themes in each bucket: `in-scope`, `not-started`, `missing-start-date`
- how many in-scope themes are overdue (`daysToTarget < 0`)
- how many in-scope themes have every sub-issue closed
- themes flagged `no-subissues` or `no-target-date`, since these need a human

Never silently drop a theme: `missing-start-date` themes are listed by name.

### Step 4: Next step

Offer to run `analyzing-theme-schedule` on the output file.

## What counts as "in scope"

An **Issue Type = Theme** issue that is **open** and whose **Start date** (an organization issue field, not a project field) is earlier than today. Themes with no Start date go in `missing-start-date`. Themes starting today or later go in `not-started`.

## Output Format

```json
{
  "exportMetadata": {
    "project": { "owner": "NASA-PDS", "number": 34, "title": "B19", "url": "..." },
    "today": "2026-12-04",
    "counts": { "projectItems": 0, "themesOpen": 0, "inScope": 0, "notStarted": 0, "missingStartDate": 0, "noSubIssues": 0 }
  },
  "themes": [
    {
      "number": 1026, "repo": "NASA-PDS/pds4-information-model", "title": "...", "url": "...",
      "assignees": ["login"], "startDate": "2026-09-18", "targetDate": "2026-11-19",
      "bucket": "in-scope", "flags": ["overdue"], "daysSinceStart": 77, "daysToTarget": -15,
      "subIssueSummary": { "total": 7, "completed": 6, "percentCompleted": 85, "open": 1, "closedNotPlanned": 0 },
      "subIssues": [ { "number": 1107, "state": "OPEN", "assignees": [], "daysSinceUpdate": 23, "linkedPullRequests": [] } ],
      "priorStatusComments": [ { "createdAt": "...", "body": "📆 10/2026 status: In work on schedule" } ]
    }
  ]
}
```

## Troubleshooting

- **`Resource not accessible` / empty sub-issues:** the token cannot read that repository. The sub-issue is recorded with `inaccessible: true` and the theme gets a human-review flag.
- **`Could not resolve to a ProjectV2`:** wrong project number or the token lacks `read:project`.
- **Rate limit:** the script waits for the reset time and retries automatically.
