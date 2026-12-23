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
| `--keep-open-file <file>` | JSON array of `"owner/repo#number"`: drafts the user wants left open for now. A draft on the list is nudged only after `--stale-days` plus 30 more days. A missing file is an empty list. | `keep-open.json` in `$PR_SWARM_STATE_DIR` |
| `--products-file <file>` | A local copy of `pds-products.yaml`. Also read from `$PR_SWARM_PRODUCTS_FILE`. | `NASA-PDS/.github` `conf/pds-products.yaml`, cached 7 days in `$PR_SWARM_STATE_DIR` |
| `--include-ignored` | Classify repositories that are not PDS EN products as usual, for a report. It never allows a write there. | skipped |

Bot-authored PRs (Dependabot, Renovate) are excluded.

## Scope: PDS EN repositories only

The swarm works only the repositories of PDS EN products, as `NASA-PDS/.github` `conf/pds-products.yaml` lists them (the file the other PDS skills read). A repository is:

- **in scope** when a product that is not marked `ignore: true` lists it, and it is not in the `forked_repositories` list;
- **not a PDS EN product** when it is in a product marked `ignore: true` (another node's tools, external dependencies) or in `forked_repositories`, even if a product also lists it. Its PRs route to `skip` with that reason;
- an **unknown product** when no product lists it. Its PRs route to `skip` and the repository is reported, so someone can add it to the file.

The repository name is matched without its owner or group, so a GitLab project is checked the same way.

A repository counts only under an owner the swarm serves: `nasa-pds`, or the owners in `PR_SWARM_OWNERS` (comma separated; the triage uses its `--owner` and `--gitlab-group`), so another owner's repository with the same name is out of scope. Scope is enforced twice. The triage records `scope` and `writesAllowed` on every record. `perform` then checks, in a dry run too, every repository a write names (the command's own target, the locator, and the record's repository) against the products file, and refuses a write to any that is not in scope, whatever the record or an agent says. `guard-merge` does the same. `--include-ignored` is for reports: it classifies those repositories but never turns a write on for them. A write that names no repository is refused after its own shape checks. If the products file cannot be fetched or does not parse, every write is refused, and the triage stops with exit code 2: there is no stale or allow-everything fallback. Use `--products-file` or `PR_SWARM_PRODUCTS_FILE` for a local copy when offline.

## Routes

| Route | When | Acts |
|---|---|---|
| `merge` | Approved, approval current, checks green, merge state CLEAN, not a release PR, not an infra repo, GitHub | `pr-triage` merges after re-checking the gate, but only the user's own PRs, or any PR when the run started with `PR_SWARM_MERGE_OTHERS=1` (see Approvals). Another author's PR is listed as "approved, waiting for your go-ahead to merge" |
| `update-branch` | Branch is behind its base and nothing else blocks it | `pr-update` merges the base branch in |
| `update` | Changes requested, or any failing check or conflict on the user's own PR, or unresolved conversations on the user's own PR | `pr-update` |
| `request-changes` | Unresolved review conversations on someone else's PR that is not yet in "changes requested" | `pr-review` submits one Request changes review that names the pending conversations |
| `ping-author` | Failing checks or a merge conflict on someone else's PR | `pr-triage` comments asking the author to resolve it |
| `review` | No review yet, review required, the approval predates later changes, or the PR is approved but BLOCKED on a required review that is still requested | `pr-review` and `pr-verifier` |
| `hold` | A linked issue is labeled `icebox` | `pr-triage` comments once asking for the ticket to be updated; the PR does not move until it is |
| `nudge-draft` | Draft idle for `--stale-days` or more (the user's own drafts too; a keep-open draft after 30 more days) | `pr-triage` posts one nudge comment |
| `escalate-human` | Release PR, infra repository, or a GitLab merge request that is otherwise ready | The user decides |
| `skip` | Draft that is not stale, approved but not mergeable yet, approved with checks still running, or a repository that is not a PDS EN product (see Scope) | Reported only |
| `error` | The PR could not be loaded | Reported; the run continues |

Every record also carries `idleDays`, `ageDays`, `stale`, `mine`, the `reasons` behind the route, and what the agents need to act on it: `requestedReviewers` (the reviews still requested, as logins or team slugs), `unresolvedThreadCount` and `unresolvedThreadAuthors`, `iceboxIssues`, `outsideContributor` (the author is not a member or owner of the organization), `isCrossRepository` (the branch is in a contributor's fork), `copilotReviewedHead` (a review by Copilot whose commit is the PR's current head, read from GraphQL; a review without a usable commit id does not count), `copilotRequested` (Copilot is a requested reviewer), and `copilotRequestNeeded` (a non-draft PR from a person in an in-scope repository, in the `review` or `request-changes` route, with neither). Non-draft PRs that are stale keep their route and appear in the stalest list.

Routing order: repository not in scope, draft, release PR, icebox issue, merge conflict, failing checks, unresolved conversations or changes requested, behind base, approved, then review.

## Merge gate

A PR merges only when every condition holds. The check runs twice: during triage, and again immediately before the merge, on fresh data.

1. The review decision is approved by a person (an approval by a bot, an app, or Copilot never counts), or by an agent review the user directed (see Approvals).
2. No commit other than a base-branch merge landed after the approval. A commit counts as a base-branch merge only when it has two parents and its second parent is already in the base branch, checked through the GitHub API; a commit subject that says "Merge branch" proves nothing. An approved PR with no readable approval time (no review at all, or a review without a usable `submittedAt`) cannot be compared with its commits, so its approval is unverifiable: the PR goes to the user and never to `merge`.
3. All checks are green and none are pending. A completed check is green only when its conclusion is `SUCCESS`, `NEUTRAL`, or `SKIPPED`, the values GitHub itself treats as passing, and a commit status is green only when its state is `SUCCESS`. A check that is expected but has not reported, or that was cancelled, is stale, or has any other or no conclusion, is not green.
4. The merge state is `CLEAN`. `BLOCKED`, `UNKNOWN`, `DIRTY`, `BEHIND`, and `UNSTABLE` are not mergeable.
5. The `pr-verifier` verdict is `pass` for the current head commit. A `fix`, `block`, or `hold` verdict never merges.
6. No review conversation from Copilot or a developer is unresolved (standard R1), and no linked issue is labeled `icebox` (I7).
7. The PR is not a release PR (a title that begins with "Release" or "RC" or contains "release candidate", or a `release/` or `rc/` branch). A title that only mentions the word, such as "Bump the parser to pick up the release fix", is not a release PR.
8. The repository is not an infrastructure repository (the name contains `infra` or `terraform` anywhere, for example `pds-infrastructure`).
9. The provider is GitHub. GitLab merges always escalate to the user.
10. The PR is the user's own (`mine` in the triage record), or the user started the run with `PR_SWARM_MERGE_OTHERS=1` in the environment. Without it, the swarm may approve another author's PR but never merges it. `perform --class merge` and `guard-merge` refuse it with exit code 15, in a dry run too, whatever is in `PR_SWARM_WRITES`. An agent never sets `PR_SWARM_MERGE_OTHERS`.

Rules that cannot be overridden:

- Never use `--admin` and never bypass branch protection or rulesets. If a PR is `BLOCKED`, for example by a code-owner review requirement, it is not mergeable and the swarm reports what is missing.
- Never merge release PRs or infrastructure repository PRs without the user.
- Merge only through `ledger-cli.mjs perform --class merge`, with the PR's triage record and the verifier verdict. The command inside must be exactly `gh pr merge <number> --repo <repo> --squash` for that PR.

## Approvals

- An approval posted by the swarm counts as human because the user curated and directs the swarm. The approval comment states that it is an agent-assisted review directed by the user, naming the user, and lists what was verified.
- The swarm approves a PR, including an approved PR that is BLOCKED only because a required review is still requested, only when it is certain: the verifier verdict is `pass` for the current head, the reviewer's decision is `approve`, there is no unresolved conversation, every check is green, and no linked issue is `icebox`. In any doubt it does not approve: it posts one comment (kind `approval-pending`) saying it would approve but will wait for a human approval to be sure.
- Merging follows whose PR it is. The user's own PRs follow the merge gate. Another author's PR is approved when the swarm is certain, and then it is not merged unless the user started the run with `PR_SWARM_MERGE_OTHERS=1`, set in the environment like `PR_SWARM_WRITES`; an agent never sets it. Agents ask `merge-allowed` before any merge: exit 15 means the merge is left to the user, so `pr-review` reports "approved; merge left to the user", and `pr-triage` and `pr-team-manager` list the PR in the run summary as "approved, waiting for your go-ahead to merge" and do not attempt the merge. With the opt-in set, the whole merge gate still applies: fresh data, `CLEAN`, a verifier `pass` for the head, the manager's sign-off, scope, and no release, infrastructure, or GitLab PR. The `approval` write class is not affected.
- After an approval the swarm re-fetches the PR and merges only if the merge gate passes on that fresh data, which means the merge state is `CLEAN`. If the PR is still `BLOCKED`, for example by a required review that the user's approval does not satisfy, it reports what is missing and stops. It never bypasses the rule.
- The user cannot approve a PR they authored, so GitHub will not accept the swarm's approval of the user's own PR. Their own PRs route to `pr-update`, and after the fixes they wait for another reviewer. Once approved by someone else and the gate passes, they may merge.
- A PR where the user is only a requested reviewer follows the normal route: review, verify, approve or request changes.

## Review conversations

Every conversation (review thread) opened by Copilot or a developer must be resolved before a PR merges: by an update that addresses it, or by a rationale posted on the thread, followed by resolving the thread (standard R1). This is a general PDS rule that belongs in the developer handbook.

- Triage reads the unresolved threads of each GitHub PR. A PR with any is never approved and never merged.
- On someone else's PR that is not in "changes requested", the route is `request-changes`: `pr-review` submits one Request changes review that names the pending conversations and who opened them, in one idempotent write (kind `review`).
- On the user's own PR, and on a PR where `pr-update` may push, the route is `update`: `pr-update` makes each requested change, or writes a rationale, replies on the thread, and resolves it. It attempts every thread, including those from human developers.
- A low-severity Copilot thread that is still open is a warning, not a block: the swarm answers it with a short rationale and resolves it (R2).
- Anything the swarm cannot resolve, because the answer is unclear or the change is outside what it may do, stays open and goes to the user as a numbered question (R3). The PR stays in "Request changes" meanwhile.
- Threads are replied to with `gh api --method POST repos/<owner>/<repo>/pulls/<n>/comments/<comment id>/replies` and resolved with the one allowed GraphQL mutation (see `perform`).

## Held PRs

A PR is held, not rejected, when something outside it has to change first.

- **Icebox.** A PR whose linked issue is labeled `icebox` has the route `hold`. A linked issue is one GitHub counts as closing, or one the description names with a keyword such as `refs #7`, `related to #7`, or `part of #7` (HTML comments in the description, such as the template's examples, are ignored). A lookup that fails for any reason other than "not found" makes the PR an `error`, never a PR without an icebox label. `pr-triage` posts one comment (kind `icebox-notice`) asking for the ticket to be updated to reflect the state, and the PR does not review or merge until the label is gone.
- **Waiting on an external release.** When the verifier returns the verdict `hold`, with `waitingFor` naming what the PR is waiting for (for example a release of a dependency), `pr-triage` posts one comment (kind `hold-notice`) saying so and does not send the PR to `pr-update`. The next run triages and verifies it again, so the hold ends on its own when the dependency is released.

## Outside contributors

An author whose association with the organization is not member or owner is an outside contributor (`outsideContributor` in the record). When such a PR lacks tests, the swarm asks the author to add them in its Request changes review (E7). `pr-update` never writes tests for an outside contributor's PR; it pushes to their branch only under the rules in "Pushing to someone else's PR", and never to a fork.

## Pushing to someone else's PR

`pr-update` pushes to the user's own PRs, and to someone else's PR when every one of these holds:

1. The repository is a PDS EN product (see Scope). Other nodes' repositories, forked repositories, and unknown products are never pushed to.
2. The change is small (documentation, wording, title, template sections, typos, an issue link, formatting, a few lines) or directly answers a Copilot or other reviewer comment on that PR.
3. The agent is confident: the verifier verdict is `pass`, or `fix` with only fix-level findings, for the PR's current head; `pr-team-manager` signed off on the change; and the repository's own tests pass in the worktree. A `block` or `hold` verdict never allows a push.
4. The branch is in the PR's own repository, where maintainers have write access. A PR from a contributor's fork is never pushed to (see Contributor forks).

`perform --class push` enforces what the code can check: the scope, a verifier verdict of `pass` or `fix` that names this PR and its current head (given with `--verdict-file`; the user's own PRs need none), a branch in the PR's own repository (a fork PR is refused), a refspec that starts from `HEAD`, and the push going only to the PR's own branch with no force. The `origin` of the worktree must be the PR's repository. The size of the change and the manager's sign-off are judgments recorded in `pr-update`'s report. Nothing here pushes unless the user listed `push` in `PR_SWARM_WRITES`.

## Contributor forks

A PR whose branch is in a contributor's fork (`isCrossRepository` in the record) is left strictly alone. The swarm never commits or pushes to it, whatever the author allowed, and `perform --class push` refuses it. The swarm only comments and reviews it (Request changes, or approve when certain, by the rules above) and asks the author to make the fixes, tests included; `pr-update` reports "left to the author (fork)".

## Copilot review

The swarm asks Copilot to review every PR it reviews, not only forks, when the record says `copilotRequestNeeded`: a GitHub PR from a person (not a bot) in an in-scope repository, not a draft, in the `review` or `request-changes` route, which Copilot has not reviewed at its current head (`copilotReviewedHead`) and is not already a requested reviewer on (`copilotRequested`). A PR with open threads therefore still gets Copilot's review. It is one write, once per head commit: `ledger-cli.mjs perform --class review --kind copilot-request --sha "$HEAD_SHA"` with the PR locator and `--record-file`, then `-- gh api --method POST repos/$REPO/pulls/$PR_NUMBER/requested_reviewers -f 'reviewers[]=copilot-pull-request-reviewer[bot]'`. `perform` accepts exactly that command for the `review` class: any other reviewer, endpoint, field, or option is rejected. It also refuses the request unless the record meets the conditions above, and the kind `copilot-request` is for no other command. Like every write, it is a dry run unless `review` is listed in `PR_SWARM_WRITES`.

## Review and update loop

1. `pr-review` and `pr-verifier` examine the PR.
2. Significant problems: `pr-review` posts inline comments and submits "changes requested". The PR waits for the author; if the author is the user, it goes to `pr-update`.
3. Minor problems (documentation, wording, title, missing issue link, template sections, typos): `pr-update` fixes them on the PR branch, then `pr-review` reviews again, approves, and merges if the gate passes and the change did not need the author.
4. The reviewer and the updater are always different agents.
5. At most 2 review and update round trips per PR. The third problem escalates to the user.
6. A verifier `block` always overrides a reviewer's `minor-fixes`: the PR gets changes requested and no formatting push is made first. `pr-team-manager` enforces this when it reconciles the two.

## Draft nudge

For a draft idle for `--stale-days` or more, `pr-triage` posts one comment that mentions the author, gives the idle time in days and the date of the last activity, and asks whether the PR needs to be revisited or should be closed. Text:

```
@AUTHOR this draft has had no activity for N days (last updated YYYY-MM-DD). Does it need to be revisited, or should it be closed? Please reply with the next step, mark it ready for review, or close it.

Posted by an agent working for @USER.
```

`USER` is the login of the person who directs the run. Every comment the swarm posts that is not an approval carries this closing line: nudges, `ping-author` comments, and reminders. Approvals carry the longer statement described under Approvals.

- The first run only proposes the comments (dry run). Posting requires the user's go-ahead and honors a batch size the user sets, for example 10 per run.
- A PR gets a nudge only if the ledger shows none was posted since its last activity. After a nudge, the PR is nudged again only when new activity occurs and it then goes idle for `--stale-days` again.
- The user's own stale drafts are nudged like any other. A draft the user wants left open for now goes on the keep-open list (`--keep-open-file`); it is nudged only after `--stale-days` plus 30 more days idle.
- The report lists every stale PR, drafts and non-drafts, ordered by idle days.

## Reminders

When the swarm has asked an author for something (a Request changes review, or a ping about failing checks or a merge conflict) and nothing has happened, it asks again instead of letting the PR sit.

- **When.** The ledger holds the swarm's own comments. A reminder is due when the PR has had no new commit and no reply for 7 days (`--reping-days`) since the swarm's last comment on it: the request, or the previous reminder. If anyone acted after that comment (the PR's last activity is later than the comment), nothing is due.
- **How many.** One reminder per idle period, at most three after each request. When the three are used up and the author is still silent, the swarm does not ping again: `should-remind` exits 14 (`escalate`), and the manager asks the user as a numbered question (key `reping-exhausted:<owner/repo>#<number>`, so it is asked once). A new request from the swarm starts the count again.
- **Who.** Only authors the swarm asked: a PR the ledger shows no request on is never reminded. The user's own PRs go to `pr-update`, not to a reminder. A first-time contributor (`firstTimeContributor` in the record) is left to the maintainers.
- **Text.** Posted as `--kind review-reminder`, once per idle period (`--activity-at` is the PR's `updatedAt`; the ledger records the reminder after it is posted, so the swarm's own comment is not counted as activity):

```
@AUTHOR a change was requested on this PR N days ago (YYYY-MM-DD) and there has been no new commit or reply since. Please address it, or reply with what you need or when to expect an update. Reminder K of 3.

Posted by an agent working for @USER.
```

## Ledger

State is kept per PR in a JSON file under `$PR_SWARM_STATE_DIR` (default `$HOME/.pr-swarm`). The directory does not have to exist: reading from a missing directory finds an empty ledger, and the directory and its subdirectories are created by the first write (a ledger record, a lock, the open questions, a run summary, or the cached products file). The file is at `<provider>/<owner%2Frepo>/<number>.json`, where the repository is URL-encoded into one directory name so two repositories can never share a ledger:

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

Comment `kind` values: `stale-nudge`, `ping-author`, `review`, `approval`, `update-summary`, `icebox-notice`, `hold-notice`, `approval-pending`, `thread-reply`, `review-reminder`, `copilot-request`. Every agent reads the ledger before it posts and writes it after. A comment of the same `kind` for the same commit is never posted twice, except a `stale-nudge`, which is keyed on the PR's last activity, and a `review-reminder`, which is due only after an idle period (see Reminders and `perform`). `roundTrips` counts completed review and update cycles. `lastSeenSha` moves on every triage run; `lastReviewedSha` moves only when a review of that commit is complete (`record-review`), so the reviewer's "changes since the last review" is never cut short by a triage run.

`scripts/ledger.mjs` implements this ledger and the write gate as a tested Node module: `Ledger` (load, save, `shouldPost`, `shouldNudge`, `recordComment`), `createWriteGate` (a write class that is not enabled is a dry run and never reaches the runner), `postComment` (post once per kind and commit), and `guardMerge` (rejects `--admin` and any PR that is not a GitHub, non-release, non-infrastructure PR routed to `merge`).

Agents call the module through `scripts/ledger-cli.mjs` instead of applying these rules by hand. Every command except `guard-merge` and `perform` without `--kind` takes `--provider github|gitlab --repo <owner/name> --number <n>`. Set `PR_SWARM_STATE_DIR` to choose where the ledger lives.

**Every write goes through `perform`.** An agent never runs `gh pr comment`, `gh pr review`, `gh pr merge`, `gh pr update-branch`, `git push`, or the `glab` equivalents directly. It runs `ledger-cli.mjs perform --class <write class> -- <the command>`. The command runs only when its class is listed in the `PR_SWARM_WRITES` environment variable (comma separated: `comment`, `update-branch`, `push`, `review`, `approval`, `merge`); with the variable unset, `perform` prints what it would run and exits 12. This makes the dry run a guarantee of the code instead of an instruction. Only `gh`, `glab`, and `git` can be run, and any `--admin` or `--hostname` is rejected. Each class runs only its own commands, checked even in a dry run: `comment` is `gh pr comment`, `gh issue comment`, or `glab mr note`; `review` is `gh pr review`, `glab mr note`, `gh api` to a pull request's `reviews` or `comments` (including a reply to a comment), or the one GraphQL mutation that resolves a review thread; `approval` is `gh pr review` or `glab mr approve`; `update-branch` is `gh pr update-branch` or `glab mr rebase`; `push` is `git push` (or `git -C <dir> push`) without any force, delete, or `+` refspec, and only to the PR's own branch (see below); `merge` is `gh pr merge`. A merge-shaped command under any other class is rejected. `approval` runs only `gh pr review --approve` (or `glab mr approve`) and `review` never approves, because an approval counts toward a merge; `glab mr note` is the same write under `comment` and `review`. A push also rejects `--prune`, `--mirror`, and a `:branch` refspec. A `gh api` write names exactly one endpoint, which must be a pull request `reviews` or `comments` path, read the way gh reads it (the one positional argument, so a review-shaped path inside a field or another option does not count); it accepts only an explicit `--method POST`, because without a method it is a read, and only the options `-X`/`--method`, `-f`/`--raw-field`, `-F`/`--field`, `--input`, `-q`/`--jq`, and `--silent`. `--hostname`, `-H`/`--header`, `--paginate`, and every other option are rejected, so a write cannot go to another host than the one the ledger records. The user turns a class on by setting `PR_SWARM_WRITES` when starting the swarm; an agent never sets or changes it.

- A comment, a review, and an approval each need `--kind` and `--sha`, plus the PR locator; `perform` refuses them without. The one exception is resolving a review thread, which changes nothing the second time. A thread reply is `--kind thread-reply` keyed by the id of the last comment in the thread, so a retry never replies twice. A comment is posted at most once per kind and commit, the check and the post happen under a per-PR lock so two runs cannot both post, and it is recorded in the ledger once it succeeds. A review submission (`--class review --kind review`) is one write per head commit, so submit all findings together in one review.
- A `stale-nudge` also needs `--activity-at <ISO time>`, the PR's last activity. It is keyed on that time, not the commit: it posts again only after activity newer than the last nudge, and the nudge is recorded with the time the post completed, so the swarm's own comment never counts as new activity.
- When the PR locator (`--repo`, `--number`) is given, or a `--kind` is used, the command must act on that same PR (`gh pr <sub> <number> --repo <repo>`, `glab mr <sub> <number> -R <repo>`, or a review API path for it); a command that targets another PR is rejected, so a post and its ledger record cannot land on different PRs. The repository must match exactly. It may carry a host prefix only for `github.com` or the host in `PR_SWARM_GITLAB_HOST`; any other prefix is a different repository.
- `--record-file` takes either one PR's triage record or the triage output file as `triage-prs.mjs --out` wrote it. With the output file, give the PR's locator (`--provider`, `--repo`, `--number`) and the command picks that PR's record, so an agent never has to cut a record out of the file.
- A push needs the PR's record the same way (`--record-file` and the locator). The push must be `git push [options] origin <branch>` or `git push [options] origin HEAD:<branch>`, where `<branch>` is the PR's own branch (the record's `headRef`). A refspec with a colon must start from `HEAD`, the worktree's checked-out PR branch; any other source (a local branch, a tag, a commit) is rejected, so only the PR's own checkout can be pushed. A push to any other branch, to a remote other than `origin`, or to a protected branch (`main`, `master`, `develop`, `trunk`, `release/*`, `rc/*`, `hotfix/*`) is rejected, and so is a push with no record, because the target cannot be checked. The only push options accepted are `-u`/`--set-upstream`, `-q`/`--quiet`, `-v`/`--verbose`, and `-n`/`--dry-run`; anything that can push more than the one branch or skip the hooks (`--follow-tags`, `--tags`, `--all`, `--no-verify`) is rejected. The `origin` of the worktree the push runs in (read from the local git config, also in a dry run) must be the PR's own repository on the right host, so the same branch name in another repository is refused.
- Resolving a review thread is `ledger-cli.mjs perform --class review --provider github --repo <owner/name> --number <n> -- gh api graphql -f 'query=<RESOLVE_THREAD_QUERY>' -f id=<thread id>`, where `<RESOLVE_THREAD_QUERY>` is the exact text exported by `scripts/ledger.mjs` as `RESOLVE_THREAD_QUERY` (`mutation($id: ID!) { resolveReviewThread(input: {threadId: $id}) { thread { isResolved } } }`). The command must be exactly those two `-f` fields and nothing else: no other query or mutation, no `-X`, `--method`, `--input`, `--hostname`, or extra field is accepted. The PR locator is required, and when `review` is enabled the command looks up which PR the thread belongs to and refuses a thread of any other PR (a dry run reads nothing, so it skips the lookup).
- `update-branch` requires the PR locator as well, and the command must act on that PR: a branch update that targets another PR or repository is rejected.
- A repository may carry a host prefix only for the locator's own provider: `github.com` for a GitHub locator and the host in `PR_SWARM_GITLAB_HOST` for a GitLab locator. A `github.com/...` path is never the same repository as a GitLab locator's.
- The command's program must match the locator's provider: `gh` for `--provider github`, `glab` for `--provider gitlab`. A `gh` command for a GitLab locator, or the reverse, is rejected, so a write cannot reach one service while being recorded for the other.
- A merge needs `--record-file <triage record json>` and `--verdict-file <verifier verdict json>`, or `--verifier-verdict pass|fix|block|hold` with `--verifier-head <commit>`, the head the verifier passed, and `--verifier-pr <owner/repo#number>`, the PR it is for. A verdict with no PR, or another PR, is refused for a merge and for a push. A verdict file must carry `pr` (such as `owner/repo#12`), `headSha`, and one standard ID per finding, and may carry an optional `notes` string for a caveat that is not a finding (the gate ignores it); a malformed record is rejected, and the guard refuses a verdict whose `pr` is not the PR being merged, because two PRs can share a head commit. Agents pass a verdict file, which binds the PR, rather than the two flags. When `merge` is enabled, `perform` re-checks the PR on fresh data first (it loads the PR again and classifies it), so a record that has gone stale cannot merge a PR that is now blocked, failing, or changed. The merge guard runs first and rejects a verdict whose head is not the record's current head, so a pass from an earlier commit cannot be reused. It lets only this exact command through: `gh pr merge <the record's number> --repo <the record's repo> --squash`.
- Every change to the ledger (`record-comment`, `record-run`, `round-trip`, and the record `perform` writes) runs under the per-PR lock and re-reads the file first, so concurrent runs cannot overwrite each other. A lock whose file is older than 10 minutes is a crashed run's and may be taken over. A run that holds a lock renews it every 2.5 minutes and checks first that it still carries its own token, so a long review, API call, or merge is never mistaken for a crashed run; if the lock was taken over anyway, the run fails after its work with an error, so the caller knows exclusive access was lost.

| Command | Extra options | Exit code |
|---|---|---|
| `perform` | `--class <write class> [--record-file <json> [--provider <p> --repo <r> --number <n>] --verdict-file <json>] [--kind <kind> --sha <commit> [--activity-at <ISO time>] [--reping-days <n>]] -- <command>` | 0 ran, 10 comment already posted or no reminder due, 11 merge or scope rejected, 12 dry run (class not enabled), 13 the command failed, 15 merge of another author's PR without `PR_SWARM_MERGE_OTHERS=1` |
| `question-add` | `--key <stable key> --text <question> [--recommendation <text>] [--link <url>]` | 0, prints `asked: <number>`, `already open: <number>`, or `already answered: <number>` |
| `question-answer` | `--number <n> --answer <text>` | 0 closed; the number is never reused |
| `question-list` | none | 0, prints the open questions as JSON |
| `summary-write` | `--input <json with prs and blocked>` | 0, prints the run summary and the file it saved |
| `should-post` | `--kind <kind> --sha <commit>` | 0 post, 10 skip: already posted for this commit |
| `should-nudge` | `--last-activity <ISO time>` | 0 nudge, 10 skip: nudged since the last activity |
| `should-remind` | `--last-activity <ISO time> [--reping-days <n>]` | 0 remind, 10 `none` (the swarm asked nothing) or `wait` (not due, or the author acted), 14 `escalate` (three reminders sent: ask the user). The output says how many reminders were sent and how long the PR has been idle |
| `record-comment` | `--kind <kind> --sha <commit> [--url <url>] [--at <ISO time>]` | 0 recorded |
| `record-run` | `--sha <commit> --route <route>` | 0 recorded |
| `record-review` | `--sha <commit>` | 0 recorded: a review of that commit has actually been posted. Never run it after a dry run, because a proposed review has not happened |
| `round-trip` | none | 0, prints the new count |
| `show` | none | 0, prints the ledger |
| `get-record` | `--record-file <triage output file>` | 0, prints that PR's triage record as JSON; 2 when the file has no record for the locator |
| `guard-merge` | `--record-file <triage record json> --verdict-file <verifier verdict json> -- gh pr merge <n> --repo <r> --squash` | 0 allowed on the record as given (it does not re-fetch the PR; only `perform --class merge` re-checks on fresh data, so `guard-merge` never authorizes a merge by itself), 11 rejected with the reason on stderr, 15 another author's PR without `PR_SWARM_MERGE_OTHERS=1` |
| `merge-allowed` | `--record-file <triage record or triage output file>` and the PR locator | 0 the PR is the user's own or `PR_SWARM_MERGE_OTHERS=1` is set, 15 the merge is left to the user (`PR_SWARM_MERGE_OTHERS=1` is not set). Run it before any merge; it checks nothing else |

Exit code 2 means bad arguments or an unreadable ledger; stop and report it. Use `should-post` and `should-nudge` only to decide whether to propose a comment in a dry run; `perform` repeats the check itself. `record-comment` and `guard-merge` are for tooling that cannot call `perform`. The test suite in `tests/` checks the commands and the module.

## Run summary and open questions

When a run has completed, `pr-team-manager` writes the summary. It lists, per PR, what was done or only proposed and why, every blocked PR with the reason, and every question still waiting for the user, each with its number and a recommended answer. The summary is printed and saved as `summary-<UTC timestamp>.md` in `$PR_SWARM_STATE_DIR`. The swarm never posts it to GitHub or GitLab.

Questions are kept in `open-questions.json` in the same directory, so a question keeps its number across runs. Adding and answering run under a lock and read the file again inside it, so two runs at once never hand out the same number or overwrite each other's question. Asking the same question again (the same `--key`) returns the number it already has, a question the user answered is never asked again, and a number is never reused. Every summary lists all still-open questions, not only the new ones. Use `question-add`, `question-answer`, `question-list`, and `summary-write` (see the table above).

## Writing rules for anything the swarm posts

- No AI-tool attribution, signature, or `Co-Authored-By` trailer anywhere: comments, commits, PR descriptions. The one required line is the swarm's own: nudges and `ping-author` comments end with `Posted by an agent working for @USER.`, and approvals carry the agent-assisted statement.
- Short and specific: what is wrong, where, and what would fix it. Link files and lines.
- Cite the standard ID from `standards.md` for each finding.
- No real infrastructure values in anything posted to a public repository.
- Dry run is the default and is enforced by `perform`. Each class of write (comment, update-branch, push, review, approval, merge) is enabled separately by the user in `PR_SWARM_WRITES`, with merge enabled last.

## Escalation

Anything the agents cannot decide goes to `pr-team-manager`. The manager answers what the standards and these rules settle, and sends the rest to the user as numbered questions with the PR links, recorded with `question-add` so they keep their numbers. A review conversation the swarm is stuck on stays open and is escalated the same way.
