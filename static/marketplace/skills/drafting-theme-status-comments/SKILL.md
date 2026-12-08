---
name: drafting-theme-status-comments
description: Draft the monthly status comment for each PDS Release Theme - close-out, "In work on schedule", or "delayed X sprints" with the Why/Impact template - from the verdicts produced by analyzing-theme-schedule. Writes drafts to local files only. Use when the user wants to draft, prepare, or review release theme status comments.
---

# Drafting Theme Status Comments

Turns the verdicts from `analyzing-theme-schedule` into ready-to-review comment files, one per theme. This skill writes local files only. Posting to GitHub is a separate skill that needs explicit approval.

## Prerequisites

- `decisions.json` from `walking-through-theme-reviews` (preferred: it holds the user's decisions, new dates, and Why/Impact answers), or `theme-verdicts-*.json` from `analyzing-theme-schedule` when drafting without a walkthrough
- The collector JSON it was based on

When `decisions.json` is present, draft exactly what the user decided. Fill each decision's `commentBody` from the templates and the user's `why`, `impact` and `statusText`, keep `approved: false`, and write the file back. Do not change a decision's action or dates. A helper does this deterministically:

```bash
cd <skill-directory>
node scripts/build-comments.mjs <decisions.json> --style full   # or --style short
```

The helper writes each `commentBody` into `decisions.json` itself and creates no per-theme files; `decisions.json` is the single source of truth, so edit `commentBody` there. The per-theme draft files in Step 3 are for the path without a walkthrough. `--style full` uses the Why/Impact template; `--style short` writes one or two sentences. A delay with no `why` or `impact` gets a `[HUMAN: ...]` placeholder, which blocks posting. Show the user the resulting comment text for every theme before moving to `posting-theme-status-comments`.

## Execution Steps

### Step 1: Determine the status month (`MM/YYYY`)

The status month is the month being reported on, not necessarily today's month:

| Day of month today | Status month |
|---|---|
| 25th or later | Current month |
| 10th or earlier | Previous month |
| 11th to 24th | Ask the user |

Examples: 11/29/2026 and 12/4/2026 both give `11/2026`. The user may override it. Confirm the month before drafting.

### Step 2: Skip themes that already have this month's status

If `priorStatusComments` already contains a comment for the same `MM/YYYY`, do not draft another. List the theme as "already statused" with a link to the comment.

### Step 3: Draft one file per theme

Write to `<OUTPUT_DIR>/drafts/<repo>-<number>.md`. Use the templates in [resources/comment-templates.md](./resources/comment-templates.md).

| Verdict | Draft |
|---|---|
| `complete` | Close-out comment. The file also records `action: close`. |
| `on-schedule` | `📆 MM/YYYY status: In work on schedule.` |
| `at-risk` | Show the user the evidence and ask: on schedule, or delayed? Draft whichever they choose. |
| `overdue` | Delayed template with the suggested new Target date and `X sprints`. |
| `needs-dates` | No comment. List the recommended Start and Target dates for the user to set on the issue. |
| `needs-human` | No draft. List what is needed. |

For delayed drafts:
- Header line: `📆 MM/YYYY status: Task is delayed X sprints.` where X is the sprint-boundary count between the old and new Target date.
- Pre-fill only what the data supports (open sub-issues, linked PRs, stale items, sprint position) as short bullets.
- Everything only a person knows (resourcing, higher-priority work, customer or TRR/DDR impact, workaround, customer coordination) is written as `[HUMAN: <the specific question>]`. Never guess these.
- Ask the user the `humanQuestions` and fill in the answers they give. Keep answers as short as the user's words allow.
- Include a front-matter block with `theme`, `action` (`comment`, `comment+close`, or `comment+retarget`), `newTargetDate`, and `unresolvedPlaceholders` (count).

### Step 4: Show a summary

List each theme with its draft path, action, and the number of unresolved `[HUMAN: ...]` placeholders. Themes with placeholders are not ready to post.

### Step 5: Next step

Tell the user to review and edit the drafts. Posting is done only by `posting-theme-status-comments`, after the user approves.

## Style Rules

- Short, factual, no narrative. A status comment is a few lines plus the two template sections.
- No sensitive information: no personal names beyond GitHub logins already on the issue, no internal hostnames, no credentials.
- Do not restate that a task is delayed beyond the header line.
