---
name: posting-theme-status-comments
description: Apply the user's approved Release Theme status decisions to GitHub - post the monthly "📆 MM/YYYY status" comment, set Start/Target date issue fields, and close completed themes. Dry run by default; writes only for decisions marked approved. Use after drafting-theme-status-comments, when the user says to post, apply, or publish the reviewed theme status comments.
---

# Posting Theme Status Comments

The only skill in the theme-status chain that writes to GitHub. It applies decisions the user has already reviewed. It never decides anything itself.

## Safety rules (never skip)

Never run `--apply` unless all three are true:

1. A reviewed `decisions.json` exists (drafts edited, no `[HUMAN` placeholders left).
2. A dry run of that exact file was run and its output shown to the user.
3. The user gave an explicit yes for that specific theme or batch.

For the first run, use `--only` with one theme, check it on GitHub, then continue with the rest. Set `"approved": true` only for decisions the user approved. A decision with `"approved": false` is never written.

## Input: decisions.json

```json
{ "project": {"owner": "NASA-PDS", "number": 34}, "statusMonth": "11/2026",
  "decisions": [ { "theme": "NASA-PDS/repo#123",
    "action": "comment | comment+close | comment+retarget | set-dates | skip",
    "commentBody": "📆 11/2026 status: In work on schedule.",
    "newTargetDate": "YYYY-MM-DD or null", "newStartDate": "YYYY-MM-DD or null",
    "approved": true } ] }
```

Build it from the drafts: `commentBody` is the text below the draft's front matter, `action` and `newTargetDate` come from the front matter.

## Usage

```bash
SKILL_DIR="static/marketplace/skills/posting-theme-status-comments"
DECISIONS="decisions.json"

# 1. Dry run (default): prints each comment and field change that would happen
node "${SKILL_DIR}/scripts/post-theme-status.mjs" "${DECISIONS}"

# 2. Apply one theme (first run)
THEME="NASA-PDS/repo#123"
node "${SKILL_DIR}/scripts/post-theme-status.mjs" "${DECISIONS}" --apply --only "${THEME}"

# 3. Apply all approved decisions
node "${SKILL_DIR}/scripts/post-theme-status.mjs" "${DECISIONS}" --apply
```

Add `--allow-non-sprint-end` only when the user explicitly wants a retarget date that is not a sprint end.

## Behavior

- Validation runs on the whole file before any write: known action, no `[HUMAN`, comment starts with `📆 MM/YYYY status:` matching `statusMonth`, retarget date is a sprint end, valid `YYYY-MM-DD` dates, start not after target.
- Live checks per theme: the issue must exist; closed issues are not closed again; a comment already starting with `📆 <statusMonth> status` is not posted twice, so re-runs are safe.
- Order per theme: set dates, then comment, then close. Execution stops at the first failed mutation and exits non-zero.
- Only three mutations can be sent: `addComment`, `closeIssue` (COMPLETED or NOT_PLANNED), `setIssueFieldValue`. Anything else is refused. Field ids for "Start date" and "Target date" are looked up by name.
- `closeReason` on a `comment+close` decision is `COMPLETED` (default) or `NOT_PLANNED` (won't fix, for example after a meeting decision to drop the theme).
- Statusing-window rule: a `set-dates` decision whose Start date is on or before today gets a dry-run WARNING, because that theme also needs a status comment. Use `comment+retarget` for it.
- `followUps` in a decision (for example "create a sub-issue") and descoping sub-issues to other themes are not performed by this script. Do them separately, with the user's approval (for example with `creating-pds-issues`), and tell the user which remain.
- Writes `<decisions-file>.applied.json` next to the input: an append-only log of each action with before and after values, including on partial failure.

## Requirements

- Node.js 18+
- `GITHUB_TOKEN` (or `gh auth login`) with repo write access and issue write permission for the themes' repositories. A dry run needs read access only.

## Troubleshooting

| Problem | Fix |
|---|---|
| `Validation failed` | Fix the listed decision; nothing was written |
| `issue not found (or no access)` | Check the theme reference and token access to that repository |
| `issue field "Target date" not found` | The token cannot read the org's issue fields, or the field was renamed |
| `HTTP 403` / `Resource not accessible` on apply | Token lacks write access; re-authenticate with `gh auth refresh -s repo` |
| Run stopped midway | Read `<decisions-file>.applied.json`, then re-run: finished comments and closes are detected and skipped |
