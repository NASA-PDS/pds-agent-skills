---
name: walking-through-theme-reviews
description: Walk the user through each Release Theme that needs a decision, one at a time, with links, evidence and a suggested action, then record the user's decisions to decisions.json for drafting and posting. Use after analyzing-theme-schedule, when the user wants to review themes one by one, make status decisions, or prepare to update and comment on theme issues.
---

# Walking Through Theme Reviews

Interactive review of the themes `analyzing-theme-schedule` flagged. The user decides each one; this skill records the decisions. It never writes to GitHub.

## Prerequisites

- `theme-verdicts-<project>-<date>.json` (and the report) from `analyzing-theme-schedule`, or the `verdicts/` directory it wrote
- The collector JSON from `collecting-theme-status`

## Workflow Position

```
collecting -> analyzing -> walking-through (this skill: decisions.json) -> drafting-theme-status-comments -> posting-theme-status-comments
```

## Steps

### Step 1: Load and order the queue

Ask for the verdicts file and an output directory. Build the queue in this order:

1. `overdue` (most overdue first)
2. `at-risk`
3. `needs-dates`
4. `needs-human`

Tell the user the count per group and that the `complete` and `on-schedule` themes come at the end as two quick batch confirmations. If `<OUTPUT_DIR>/decisions.json` already exists, offer to resume where it left off (skip themes that already have a decision).

### Step 1b: Refresh live state

The collector snapshot goes stale while a review is under way (themes get closed, Target dates move, status comments get posted). Before the walkthrough, and again before each card, re-check live state:

```bash
cd <skill-directory>
node scripts/refresh-theme-state.mjs <collector.json> --verdicts "$OUTPUT_DIR/verdicts"
```

Each entry has `changes` listing differences from the snapshot. Drop themes that are now closed, and tell the user ("#1026 was closed a few minutes ago, so I skipped it"). If a Target date moved or a new status comment appeared, say so on the card.

### Step 2: Present one theme at a time

Show a short card, then ask for the decision. Never show more than one theme per message. Keep the card to what a person needs to decide:

```
Theme 3 of 19 - OVERDUE (high confidence)
<title>  <theme url>
Assignee: @login   Start 2026-09-18   Target 2026-11-19 (15 days past)   Done 6/7
Why this verdict: <2-4 evidence bullets, each with a link>
Open work: <each open sub-issue: link, assignee, days since update, project status, PR class + link>
Prior status: <last 📆 comment, date, and a link>
Possible diversion: <high-severity or other issues the assignee closed since Start, with links; from assignee-activity.json>
Closeness: <one sentence>
Suggested: new Target 2026-12-10 (+1 sprint) because <one line>
Questions only you can answer: <the verdict's humanQuestions, numbered>
```

Include direct links so the user can open anything. Do not pad the card with narrative.

**Every question must be self-contained.** The question dialog may be all the user sees, so put the full theme URL (and the URLs of the open sub-issues or PRs the question is about) inside each AskUserQuestion question text, not only in the card above it.

When asking "Why was the task delayed?", offer the likely cause from the "Possible diversion" data as the first option (for example "Higher-priority work took precedence: <link to the high-severity issue>"), and let the user pick it or describe another.

### Step 3: Ask for the decision

Use AskUserQuestion with numbered questions and numbered options. Offer these options by verdict, plus "Other" for free text:

| Verdict | Options |
|---|---|
| overdue, at-risk | 1a In work on schedule (no change). 1b Delayed to the suggested Target date. 1c Delayed to a different date (user gives it). 1d Skip for now. |
| needs-dates | 1a Set the suggested Start and Target dates. 1b Set different dates. 1c Skip for now. |
| needs-human | 1a Status as in work on schedule. 1b Delayed (user gives date). 1c Needs sub-issues first (note it, no comment). 1d Skip for now. |

Also offer these when they fit: **re-baseline** a not-started theme (new Start and Target dates, with a comment that work has not started); **descope** (record a manual follow-up to move the open sub-issues to other themes, then comment on schedule or delayed as the user decides); **close as won't fix** (action `comment+close` with `closeReason: "NOT_PLANNED"`, for example after a meeting decision); and **create a sub-issue** (a `followUps` entry, performed later with the creating-pds-issues skill and the user's approval).

**Statusing-window rule.** When dates are set or changed so that the theme's Start date is on or before today, it falls in the current statusing window and needs a status comment too. A Start date in the future needs none. For `needs-dates` themes, ask for the new dates first, then confirm the comment wording if the window rule applies.

A new Target date must be a sprint end date. Check with `analyzing-theme-schedule/scripts/sprint-info.mjs --new-target`, and tell the user the number of sprints delayed.

For **delayed** decisions, ask a follow-up for the two template answers (numbered): "2. Why was the task delayed?" and "3. What is the impact of the delay?". Offer to pre-fill short, factual draft text from the evidence (open sub-issues, PR state) that the user can accept or edit. Never invent resourcing, customer, or TRR/DDR impact. If the user does not know, record `[HUMAN: ...]` so the draft cannot be posted until it is filled in.

### Step 4: Record each decision immediately

After every answer, update `<OUTPUT_DIR>/decisions.json` so the session can be resumed:

```json
{
  "project": { "owner": "NASA-PDS", "number": 34 },
  "statusMonth": "11/2026",
  "decisions": [
    {
      "theme": "NASA-PDS/pds4-information-model#1026",
      "verdict": "overdue",
      "action": "comment+retarget",
      "newTargetDate": "2026-12-10",
      "newStartDate": null,
      "delayedSprints": 1,
      "why": "...",
      "impact": "...",
      "notes": "free text the user added",
      "commentBody": null,
      "approved": false
    }
  ]
}
```

Actions: `comment` (on schedule), `comment+retarget` (delayed), `comment+close`, `set-dates`, `skip`. Leave `commentBody` null and `approved` false; the drafting skill fills `commentBody`, and approval comes only from the user at the posting step.

Decisions may also carry `statusText` (the sentence for an on-schedule comment), `closeReason` (`COMPLETED` default, or `NOT_PLANNED`), and `followUps` (manual or separately approved actions such as creating a sub-issue). Ask once, before drafting, which comment style the user wants for delayed themes: the full Why/Impact template or a short one-liner.

### Step 5: Batch confirmations

After the queue:
- **complete** themes: list them with links and the one-line reason; ask which to close with a close-out comment (default none until the user says).
- **on-schedule** themes: list them; ask which to comment "in work on schedule".

### Step 6: Summarize and hand off

Show a table of every decision (theme link, action, new dates, delayed sprints). Then offer `drafting-theme-status-comments` to build the comment text from `decisions.json`, and, after the user reviews the drafts, `posting-theme-status-comments` (dry run first).

## Rules

- One theme per message. Number every question. Always include links.
- The user decides; suggestions are only suggestions.
- Never write to GitHub, and never mark a decision `approved`.
- If the user says they are behind on many themes, do not argue with the verdicts. Record what they decide.
