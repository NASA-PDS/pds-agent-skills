---
name: triaging-open-prs
description: Triage every open, non-bot pull request and merge request across NASA-PDS GitHub and the PDS GitLab. Routes each one to merge, review, update, author ping, branch update, draft nudge, or human escalation, with a read-only dry run by default. Use when the user asks to triage open PRs, run the PR swarm, find mergeable PRs, find stale PRs or drafts, or see what needs review.
---

# Triaging Open Pull Requests

Classifies all open, non-bot pull requests (GitHub) and merge requests (GitLab) and routes each one to the agent or person who should act. The script `scripts/triage-prs.mjs` is read-only. The agents in this marketplace (`pr-triage`, `pr-review`, `pr-verifier`, `pr-update`, `pr-team-manager`) carry out the routes.

## Prerequisites

- GitHub CLI `gh`, authenticated, with access to the `NASA-PDS` organization
- GitLab CLI `glab`, authenticated for the GitLab host (skip with `--no-gitlab`)
- Node.js v18 or newer
- Credentials come from the CLI logins or the environment, and state lives in files, so the same commands run from a workstation, an EC2 instance, or a CI runner

## Run the triage

Run each command as its own Bash call. Set the values first:

```bash
ME_GITHUB="<github-login>"
ME_GITLAB="<gitlab-username>"
export PR_SWARM_GITLAB_HOST="<gitlab-host>"
SKILL_DIR="<path-to-this-skill>"
OUT_FILE="$HOME/.claude/tmp/triage.json"
```

```bash
node "$SKILL_DIR/scripts/triage-prs.mjs" --me "$ME_GITHUB" --me-gitlab "$ME_GITLAB" --out "$OUT_FILE"
```

The console prints counts per route and the stalest PRs. The full per-PR records, with reasons, are in `$OUT_FILE`.

### Flags

| Flag | Meaning | Default |
|---|---|---|
| `--me <login>` | GitHub login of the user the swarm acts for. PRs they authored route to `update`; the swarm cannot approve them. Required. | none |
| `--me-gitlab <username>` | The same user's GitLab username. | none |
| `--stale-days <n>` | A PR or MR with no activity for this many days is stale. The same threshold applies to drafts and non-drafts. | 14 |
| `--no-gitlab` | Skip GitLab. | GitLab included |
| `--out <file>` | Write the full JSON to this file. | console summary only |
| `--owner <org>` | GitHub organization to scan. | `NASA-PDS` |
| `--repo <owner/name>` | Limit to one repository; repeatable. | whole organization |
| `--gitlab-host <host>` | GitLab host. Required unless `--no-gitlab`. | `$PR_SWARM_GITLAB_HOST` |
| `--gitlab-group <group>` | GitLab group to scan. | `nasa-pds` |
| `--report-file <file>` | JSON list of PRs the stale-PR report flagged, as `[{"pr": "owner/repo#number", "reportedAt": "<ISO timestamp>"}]`. A draft nudge is skipped for a PR flagged inside the window. | none |
| `--report-window-days <n>` | How many days a report flag suppresses a nudge. Used only with `--report-file`. | 7 |

Bot-authored PRs (Dependabot, Renovate) are excluded.

## Routes

| Route | When | Acts |
|---|---|---|
| `merge` | Approved, approval current, checks green, merge state CLEAN, not a release PR, not an infra repo, GitHub | `pr-triage` merges after re-checking the gate |
| `update-branch` | Branch is behind its base and nothing else blocks it | `pr-update` merges the base branch in |
| `update` | Changes requested, unresolved discussions, or any failing check or conflict on the user's own PR | `pr-update` |
| `ping-author` | Failing checks or a merge conflict on someone else's PR | `pr-triage` comments asking the author to resolve it |
| `review` | No review yet, review required, or the approval predates later changes | `pr-review` and `pr-verifier` |
| `nudge-draft` | Draft idle for `--stale-days` or more | `pr-triage` posts one nudge comment |
| `escalate-human` | Release PR, infra repository, or a GitLab merge request that is otherwise ready | The user decides |
| `skip` | Draft that is not stale, approved but not mergeable yet, or approved with checks still running | Reported only |
| `error` | The PR could not be loaded | Reported; the run continues |

Every record also carries `idleDays`, `ageDays`, `stale`, `mine`, and the `reasons` behind the route. Non-draft PRs that are stale keep their route and appear in the stalest list.

Routing order: draft, release PR, merge conflict, failing checks, changes requested or unresolved discussions, behind base, approved, then review.

## Merge gate

A PR merges only when every condition holds. The check runs twice: during triage, and again immediately before the merge, on fresh data.

1. The review decision is approved by a human, or by an agent review the user directed (see Approvals).
2. No commit other than a base-branch merge landed after the approval. A commit counts as a base-branch merge only when it has two parents and its second parent is already in the base branch, checked through the GitHub API; a commit subject that says "Merge branch" proves nothing.
3. All checks are green and none are pending. A completed check is green only when its conclusion is `SUCCESS`, `NEUTRAL`, or `SKIPPED`, the values GitHub itself treats as passing, and a commit status is green only when its state is `SUCCESS`. A check that is expected but has not reported, or that was cancelled, is stale, or has any other or no conclusion, is not green.
4. The merge state is `CLEAN`. `BLOCKED`, `UNKNOWN`, `DIRTY`, `BEHIND`, and `UNSTABLE` are not mergeable.
5. The `pr-verifier` verdict is `pass` for the current head commit.
6. The PR is not a release PR (a title that begins with "Release" or "RC" or contains "release candidate", or a `release/` or `rc/` branch). A title that only mentions the word, such as "Bump the parser to pick up the release fix", is not a release PR.
7. The repository is not an infrastructure repository (the name contains `infra` or `terraform` anywhere, for example `pds-infrastructure`).
8. The provider is GitHub. GitLab merges always escalate to the user.

Rules that cannot be overridden:

- Never use `--admin` and never bypass branch protection or rulesets. If a PR is `BLOCKED`, for example by a code-owner review requirement, it is not mergeable and the swarm reports what is missing.
- Never merge release PRs or infrastructure repository PRs without the user.
- Merge only through `ledger-cli.mjs perform --class merge`, with the PR's triage record and the verifier verdict. The command inside must be exactly `gh pr merge <number> --repo <repo> --squash` for that PR.

## Approvals

- An approval posted by the swarm counts as human because the user curated and directs the swarm. The approval comment states that it is an agent-assisted review directed by the user, naming the user, and lists what was verified.
- The user cannot approve a PR they authored. Their own PRs route to `pr-update`, and after the fixes they wait for another reviewer. Once approved by someone else and the gate passes, they may merge.
- A PR where the user is only a requested reviewer follows the normal route: review, verify, approve or request changes.

## Review and update loop

1. `pr-review` and `pr-verifier` examine the PR.
2. Significant problems: `pr-review` posts inline comments and submits "changes requested". The PR waits for the author; if the author is the user, it goes to `pr-update`.
3. Minor problems (documentation, wording, title, missing issue link, template sections, typos): `pr-update` fixes them on the PR branch, then `pr-review` reviews again, approves, and merges if the gate passes and the change did not need the author.
4. The reviewer and the updater are always different agents.
5. At most 2 review and update round trips per PR. The third problem escalates to the user.

## Draft nudge

For a draft idle for `--stale-days` or more, `pr-triage` posts one comment that mentions the author, gives the idle time in days and the date of the last activity, and asks whether the PR needs to be revisited or should be closed. Text:

```
@AUTHOR this draft has had no activity for N days (last updated YYYY-MM-DD). Does it need to be revisited, or should it be closed? Please reply with the next step, mark it ready for review, or close it.

Posted by an agent working for @USER.
```

`USER` is the login of the person who directs the run. Every comment the swarm posts that is not an approval carries this closing line: nudges and `ping-author` comments. Approvals carry the longer statement described under Approvals.

- The first run only proposes the comments (dry run). Posting requires the user's go-ahead and honors a batch size the user sets, for example 10 per run.
- A PR gets a nudge only if the ledger shows none was posted since its last activity. After a nudge, the PR is nudged again only when new activity occurs and it then goes idle for `--stale-days` again.
- The report lists every stale PR, drafts and non-drafts, ordered by idle days.

## Ledger

State is kept per PR in a JSON file under `$PR_SWARM_STATE_DIR` (default `$HOME/.pr-swarm`), at `<provider>/<owner>__<repo>/<number>.json`:

```json
{
  "pr": "owner/repo#number",
  "lastSeenSha": "head commit id at the last triage run",
  "lastReviewedSha": "head commit id of the last completed review",
  "lastRoute": "review",
  "lastRunAt": "2026-01-01T00:00:00Z",
  "roundTrips": 0,
  "comments": [
    {"kind": "stale-nudge", "postedAt": "2026-01-01T00:00:00Z", "url": "comment url", "sha": "head commit id"}
  ]
}
```

Comment `kind` values: `stale-nudge`, `ping-author`, `review`, `approval`, `update-summary`. Every agent reads the ledger before it posts and writes it after. A comment of the same `kind` for the same commit is never posted twice, except a `stale-nudge`, which is keyed on the PR's last activity (see `perform`). `roundTrips` counts completed review and update cycles. `lastSeenSha` moves on every triage run; `lastReviewedSha` moves only when a review of that commit is complete (`record-review`), so the reviewer's "changes since the last review" is never cut short by a triage run.

`scripts/ledger.mjs` implements this ledger and the write gate as a tested Node module: `Ledger` (load, save, `shouldPost`, `shouldNudge`, `recordComment`), `createWriteGate` (a write class that is not enabled is a dry run and never reaches the runner), `postComment` (post once per kind and commit), and `guardMerge` (rejects `--admin` and any PR that is not a GitHub, non-release, non-infrastructure PR routed to `merge`).

Agents call the module through `scripts/ledger-cli.mjs` instead of applying these rules by hand. Every command except `guard-merge` and `perform` without `--kind` takes `--provider github|gitlab --repo <owner/name> --number <n>`. Set `PR_SWARM_STATE_DIR` to choose where the ledger lives.

**Every write goes through `perform`.** An agent never runs `gh pr comment`, `gh pr review`, `gh pr merge`, `gh pr update-branch`, `git push`, or the `glab` equivalents directly. It runs `ledger-cli.mjs perform --class <write class> -- <the command>`. The command runs only when its class is listed in the `PR_SWARM_WRITES` environment variable (comma separated: `comment`, `update-branch`, `push`, `review`, `approval`, `merge`); with the variable unset, `perform` prints what it would run and exits 12. This makes the dry run a guarantee of the code instead of an instruction. Only `gh`, `glab`, and `git` can be run, and any `--admin` is rejected. Each class runs only its own commands, checked even in a dry run: `comment` is `gh pr comment`, `gh issue comment`, or `glab mr note`; `review` is `gh pr review`, `glab mr note`, or `gh api` to a pull request's `reviews` or `comments`; `approval` is `gh pr review` or `glab mr approve`; `update-branch` is `gh pr update-branch` or `glab mr rebase`; `push` is `git push` (or `git -C <dir> push`) without any force, delete, or `+` refspec; `merge` is `gh pr merge`. A merge-shaped command under any other class is rejected. `approval` runs only `gh pr review --approve` (or `glab mr approve`) and `review` never approves, because an approval counts toward a merge; `glab mr note` is the same write under `comment` and `review`. A push also rejects `--prune`, `--mirror`, and a `:branch` refspec, and `gh api` accepts only POST. The user turns a class on by setting `PR_SWARM_WRITES` when starting the swarm; an agent never sets or changes it.

- A comment needs `--kind` and `--sha`, plus the PR locator. It is posted at most once per kind and commit, the check and the post happen under a per-PR lock so two runs cannot both post, and it is recorded in the ledger once it succeeds. A review submission (`--class review --kind review`) is one write per head commit, so submit all findings together in one review.
- A `stale-nudge` also needs `--activity-at <ISO time>`, the PR's last activity. It is keyed on that time, not the commit: it posts again only after activity newer than the last nudge, and the nudge is recorded with the time the post completed, so the swarm's own comment never counts as new activity.
- When the PR locator (`--repo`, `--number`) is given, or a `--kind` is used, the command must act on that same PR (`gh pr <sub> <number> --repo <repo>`, `glab mr <sub> <number> -R <repo>`, or a review API path for it); a command that targets another PR is rejected, so a post and its ledger record cannot land on different PRs. The repository must match exactly. It may carry a host prefix only for `github.com` or the host in `PR_SWARM_GITLAB_HOST`; any other prefix is a different repository.
- A merge needs `--record-file <triage record json>`, `--verifier-verdict pass|fix|block`, and `--verifier-head <commit>`, the head the verifier passed. When `merge` is enabled, `perform` re-checks the PR on fresh data first (it loads the PR again and classifies it), so a record that has gone stale cannot merge a PR that is now blocked, failing, or changed. The merge guard runs first and rejects a verdict whose head is not the record's current head, so a pass from an earlier commit cannot be reused. It lets only this exact command through: `gh pr merge <the record's number> --repo <the record's repo> --squash`.
- Every change to the ledger (`record-comment`, `record-run`, `round-trip`, and the record `perform` writes) runs under the per-PR lock and re-reads the file first, so concurrent runs cannot overwrite each other.

| Command | Extra options | Exit code |
|---|---|---|
| `perform` | `--class <write class> [--record-file <json> --verifier-verdict <v> --verifier-head <commit>] [--kind <kind> --sha <commit> [--activity-at <ISO time>]] -- <command>` | 0 ran, 10 comment already posted, 11 merge rejected, 12 dry run (class not enabled), 13 the command failed |
| `should-post` | `--kind <kind> --sha <commit>` | 0 post, 10 skip: already posted for this commit |
| `should-nudge` | `--last-activity <ISO time>` | 0 nudge, 10 skip: nudged since the last activity |
| `record-comment` | `--kind <kind> --sha <commit> [--url <url>] [--at <ISO time>]` | 0 recorded |
| `record-run` | `--sha <commit> --route <route>` | 0 recorded |
| `record-review` | `--sha <commit>` | 0 recorded: a review of that commit is complete |
| `round-trip` | none | 0, prints the new count |
| `show` | none | 0, prints the ledger |
| `guard-merge` | `--record-file <triage record json> --verifier-verdict <v> --verifier-head <commit> -- gh pr merge <n> --repo <r> --squash` | 0 allowed, 11 rejected with the reason on stderr |

Exit code 2 means bad arguments or an unreadable ledger; stop and report it. Use `should-post` and `should-nudge` only to decide whether to propose a comment in a dry run; `perform` repeats the check itself. `record-comment` and `guard-merge` are for tooling that cannot call `perform`. The test suite in `tests/` checks the commands and the module.

## Writing rules for anything the swarm posts

- No AI-tool attribution, signature, or `Co-Authored-By` trailer anywhere: comments, commits, PR descriptions. The one required line is the swarm's own: nudges and `ping-author` comments end with `Posted by an agent working for @USER.`, and approvals carry the agent-assisted statement.
- Short and specific: what is wrong, where, and what would fix it. Link files and lines.
- Cite the standard ID from `standards.md` for each finding.
- No real infrastructure values in anything posted to a public repository.
- Dry run is the default and is enforced by `perform`. Each class of write (comment, update-branch, push, review, approval, merge) is enabled separately by the user in `PR_SWARM_WRITES`, with merge enabled last.

## Escalation

Anything the agents cannot decide goes to `pr-team-manager`. The manager answers what the standards and these rules settle, and sends the rest to the user as numbered questions with the PR links.
