# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- **terraform-conventions**, **generating-accomplishments** and **creating-pds-pull-requests** refer to the guidelines repository as `NASA-PDS/pds-dev-handbook`
  - The skill and its bundled guidelines name `pds-dev-handbook` as the canonical copy
  - The embedded `pds-products.yaml` lists `pds-dev-handbook` under the same product
  - The Terraform reviewer section of the PR template points at `NASA-PDS/pds-dev-handbook`
- **dependabot-alerts-exporting** and **sonarcloud-security-exporting** now skip repositories that belong to a product marked `ignore: true` in `NASA-PDS/.github` `conf/pds-products.yaml` (forks, other nodes' tools, ops noise) for the `nasa-pds` organization
  - The skipped repositories are listed in the console output; the Dependabot export also records `ignoredRepositories` and `unmappedRepositories` (repos in no product, scanned anyway) in `exportMetadata`
  - `--include-ignored` exports them anyway; `--repo` / `--project` always honor an explicitly named repository
  - If the config cannot be downloaded the scripts stop instead of exporting unfiltered data
  - The shared parser lives in `shared-resources/products-config.mjs` with offline tests in `shared-resources/test-products-config.mjs`
  - `create-marketplace-zips.js` adds `shared-resources/` (without test files) next to the skill folder in any skill zip whose scripts reference it, so the relative import works after extraction
- **creating-pds-issues** now iterates with the user before and after drafting, and keeps issues short
  - New Section 1a asks numbered follow-up questions until required fields are specific, never inventing missing detail, and checks for duplicate issues first
  - Section 1a checks, using the target repository's context, whether a Task is really a Bug or Feature Request and proposes the better type
  - Section 1a asks whether to assign a specific build (`B<number>` label, offered from the repo's existing build labels), a specific assignee, and whether to add the issue to the current sprint (`sprint-backlog` label)
  - New Section 2a requires the user to approve the full draft (title, labels, body, assumptions) before the issue is created; Tasks skip this approval
  - Section 2 adds length limits: 1-3 sentence description fields, one action per reproduction step, no log dumps
- **generating-accomplishments** now groups output by the PDC accounts used in the HQ bi-weekly report: Platform Engineering, Node Support and CloudOps, plus Cybersecurity
  - Accounts are assigned from the product `work_area` in `pds-products.yaml` (PDC Platform Engineering, PDC Node Support, PDC Cloud Operations, PDS Cybersecurity); no repo lists are hard-coded in the skill
  - Shared repos fall back to the Work Area of the parent theme issue, read from the org issue field via `gh api graphql`; items with an unknown work area go to an **Unassigned** section instead of being guessed
  - "At a Glance" table now has per-account columns; the cloud-adjacent section is limited to cloud/AWS work that maps to none of the accounts
  - Replaces the work-stream layout (Core Data Services / Planetary Data Cloud / Web Modernization); the legacy layout is still available on request
  - `pds-products.yaml` synced with `NASA-PDS/.github` main: `pdc-tenant-infra` moved to `cloud-platform-engineering`, `pdc-node-support` now lists `pdscloud-node-support`
  - Step 0 upstream check now also watches `work_area` changes
- **dependabot-alerts-triaging** example commit message no longer includes a `Co-Authored-By` trailer

### Fixed

- **terraform-conventions** is now registered in `static/data/registry.json`, so regenerating `.claude-plugin/marketplace.json` keeps it instead of dropping the hand-added plugin entry

### Added

- **triaging-open-prs** skill and the **pr-triage**, **pr-review**, **pr-verifier**, **pr-update** and **pr-team-manager** agents form a PR swarm for the open pull request queue on GitHub and the PDS GitLab
  - `scripts/triage-prs.mjs` is read-only: it excludes bot PRs and routes each PR to merge, review, update, update-branch, ping-author, nudge-draft, or escalate-human, and reports idle time and the stalest PRs (`--stale-days`, default 14)
  - The merge gate requires a current approval, green checks, merge state `CLEAN`, a passing verifier verdict, and a non-release, non-infrastructure GitHub PR; it never bypasses branch protection, and GitLab merges always go to the user
  - `pr-verifier` checks the PR against its linked issue, test evidence in the description or comments, and `standards.md`, a draft checklist of PR, commit, documentation, security, and Terraform standards that is expected to move to the PDS development guidelines repository
  - `pr-review` uses the code-review skill on the changes since the last review; minor fixes go to `pr-update`, with at most 2 review and update round trips before escalation
  - Draft nudges post one comment per idle period asking the author whether the PR should be revisited or closed; a per-PR ledger prevents duplicate comments
  - Everything runs as a dry run until the user enables each class of write
  - Nudge and ping-author comments end with a line stating that an agent posted them on behalf of the user
  - A test suite in `tests/` (`npm test`, Node built-in runner, no dependencies) checks the acceptance criteria of the swarm issues, and the `Tests` workflow runs it on every pull request; each test group names its issue (#74 classifier and merge gate, #75 agent and standards lint, #76 bundle generation, #78 ledger and write gating, #79 nudge window)
  - `scripts/ledger.mjs` implements the per-PR ledger, the dry-run write gate, and the merge guard that rejects `--admin`; `scripts/ledger-cli.mjs` exposes them as commands (`should-post`, `should-nudge`, `record-comment`, `record-run`, `round-trip`, `show`, `guard-merge`) that the orchestrator calls, with exit code 10 for "do not post" and 11 for a rejected merge; `scripts/nudge-window.mjs` with `--report-file` and `--report-window-days` skips a draft nudge for a PR the stale-PR report flagged recently
  - Every swarm write goes through `ledger-cli.mjs perform`, which runs the command only when its write class is listed in `PR_SWARM_WRITES`; with the variable unset every write is a dry run (exit code 12). A comment is posted at most once per kind and commit under a per-PR lock, and a merge must match the classified PR exactly and carry a passing verifier verdict
  - `perform` allows each write class only its own commands (a merge-shaped command runs only as `merge`, a push never forces), a merge needs a verifier verdict that names the current head, and every ledger change runs under the per-PR lock
  - Only the check conclusions `SUCCESS`, `NEUTRAL`, and `SKIPPED` are green, so a cancelled, stale, unknown, or missing conclusion is not, and `EXPECTED` is pending
  - Any repository name containing `infra` or `terraform` is an infrastructure repository, a base-branch merge after an approval is confirmed through the GitHub API instead of its commit subject, and a GitHub search that hits its cap fails the run instead of dropping PRs
  - The ledger keeps `lastReviewedSha` apart from `lastSeenSha` (`record-review`), so a triage run cannot cut a review short; `perform` rejects a command that acts on a different PR or a different repository than its locator (an exact match; a host prefix is accepted only for `github.com` or `PR_SWARM_GITLAB_HOST`) and re-checks a PR on fresh data before it merges
  - A stale nudge is keyed on the PR's last activity (`--activity-at`) and recorded when the post completes, so it repeats only after new activity and never because of its own comment; a request-changes review is submitted as one `perform --class review --kind review` write per head commit; a GitHub PR with unresolved review threads routes to `request-changes` (someone else's PR) or `update` (the user's own), never `merge`
  - `perform` also keeps `review` and `approval` apart (`--approve` only under `approval`), rejects a push that prunes, mirrors, or deletes through a `:branch` refspec and a `gh api` call that is not a POST, and counts a commit status as green only when its state is `SUCCESS`
  - `generate-marketplace.js` accepts optional `registryPath` and `marketplacePath` so tests run it on temporary copies
  - The swarm installs as one plugin, `pr-swarm`, that bundles both skills and all five agents; the registry has a new `bundles` array and a `bundled_in` field, and `generate-marketplace.js` emits `.md` agent paths, which `claude plugin validate` requires
  - Review conversations: every Copilot or developer thread is resolved by a fix, or a rationale followed by resolving it, before a merge (standard R1, destined for the developer handbook). Triage reads the unresolved threads and who opened them; a PR with any is never approved or merged, someone else's PR gets one Request changes review naming them (route `request-changes`), and `pr-update` attempts every thread on the user's own PR, leaving a stuck one open as a question. Resolving a thread is the only GraphQL call `perform` accepts
  - An approved PR that is BLOCKED on a requested review routes to `review`. The swarm approves as the user only when certain (verifier `pass` for the current head, reviewer `approve`, no open conversation, checks green, no icebox issue), merges only if the merge state is then `CLEAN`, and otherwise comments that it will wait for a human approval; the skipped reason names the missing reviewers
  - A PR whose linked issue is labeled `icebox` has the route `hold` and gets one comment asking for the ticket to be updated; the verifier verdict `hold` (with `waitingFor`) covers a PR waiting on an external release; a verdict record names its `headSha`, one standard ID per finding, `warnings`, and `passed`, and a verifier `block` overrides a reviewer's `minor-fixes`
  - An outside contributor's PR without tests is returned to the author with a request for tests, and `pr-update` never writes them; Copilot's `Co-authored-by` trailers are not a C6 violation; the verifier reads SonarCloud's public API (`curl`, GET only, because `WebFetch` gets HTTP 403) for the quality gate, coverage, and severities, and lists S4 as unconfirmed when it cannot
  - The swarm works only PDS EN repositories, as `NASA-PDS/.github` `conf/pds-products.yaml` lists them: a repository in an `ignore: true` product, in `forked_repositories`, or in no product routes to `skip` (`scope` and `writesAllowed` on the record), and `perform` and `guard-merge` refuse a write to it in a dry run too. `--include-ignored` classifies them for reports and never allows a write. The products file is cached for 7 days (`--products-file` or `PR_SWARM_PRODUCTS_FILE` for a local copy); if it cannot be loaded, every write is refused and the triage stops. The shared parser also reads `forked_repositories`
  - `pr-update` may push small fixes, or fixes that answer a reviewer comment, to someone else's PR in a PDS EN repository when the verifier verdict is `pass` or `fix` for the current head, the manager signed off, and the tests pass; only a branch in the PR's own repository is pushed, `perform --class push` refuses a push without that verdict, and a push refspec with a colon must start from `HEAD`
  - A contributor's fork PR (`isCrossRepository`) is never committed or pushed to: `perform --class push` refuses it and `pr-update` reports "left to the author (fork)". The swarm comments and reviews it, and asks the author for the fixes
  - Copilot is asked to review every PR the swarm reviews (route `review` or `request-changes`; non-draft, from a person, in an in-scope GitHub repository), once per head, when it has not reviewed the current head and is not already requested. `copilotReviewedHead` compares the commit of Copilot's review (read from GraphQL, paged, a review without a commit id does not count) with the head, so a rebased or backdated commit is not mistaken for a reviewed one. Ledger kind `copilot-request`; `perform --class review` accepts exactly the `requested_reviewers` call with that one reviewer
  - Reminders: after the swarm's own request (a Request changes review or a ping), a PR with no new commit or reply for 7 days (`--reping-days`) gets a `review-reminder` comment, once per idle period and at most three times; `should-remind` exits 14 once they are used up and the manager asks the user instead of pinging again. First-time contributors and the user's own PRs are not reminded
  - `ledger-cli.mjs get-record` prints one PR's record from the triage output file; the verdict file may carry an optional `notes` string that no gate reads; a missing state directory reads as empty and is created by the first write; `pr-review` documents the review payload, the closing line every non-approval review carries, a whole-PR finding (`"file": "(PR)"`, line 0), and a shortcut to read a tiny diff directly when the code-review skill is unavailable
  - Hardening from review: `gh api` writes name exactly one review endpoint, read as gh reads it, and allow only the options a review needs (no `--hostname`, `-H`, or `--paginate`); an approved PR with no readable approval time is unverifiable and goes to the user; a lock held by a running run is renewed on a heartbeat after its token is checked, and a run whose lock was taken over fails loudly
  - E2 stays a judgment with no coverage number, left to the developer handbook
  - Review fixes: a verdict must name its PR for a merge and a push (`--verifier-pr`); a push to a PR whose record does not say whose it is needs the verdict; `--hostname` is rejected on every write; scope also checks the owner (`nasa-pds`, or `PR_SWARM_OWNERS`); an approval by a bot, an app, or Copilot does not satisfy the merge gate; a single record file must match the PR locator; a comment is not written once its lock was lost; a host prefix counts only for github.com and the configured GitLab host; a command names its repository once (a second `--repo` or `-R` is rejected); a comment is always a new one (`--edit-last` and `--delete-last` are rejected) and a review posted through the API never carries the APPROVE event, as a field or in its payload file; open questions and the ledger are not saved by a run that lost the lock; `guard-merge` says it checks the record as given and never authorizes a merge by itself
  - The swarm may approve another author's PR but merges only the user's own, unless the user starts the run with `PR_SWARM_MERGE_OTHERS=1` in the environment (agents never set it, like `PR_SWARM_WRITES`). `perform --class merge` and `guard-merge` refuse another author's PR without it, in a dry run too, with the new exit code 15; `merge-allowed` tells an agent beforehand. Such PRs are listed in the run summary as approved and waiting for the user's go-ahead to merge. With the opt-in, the whole merge gate still applies
  - The user's own stale drafts are nudged, and `--keep-open-file` lists drafts that are nudged only after 30 more idle days
  - A push is accepted only to the PR's own branch (the record's `headRef`, never a protected branch), a command's program must match the locator's provider, `--record-file` accepts the triage output file with the PR's locator, `--verdict-file` takes the verifier's record, the per-PR lock is reclaimed atomically with an ownership token, and the ledger directory encodes the repository so two repositories never share one
  - `perform` refuses a review or an approval without `--kind` and `--sha` (resolving a review thread is the one exception, since resolving twice changes nothing), a thread reply is recorded as `thread-reply` keyed by the id of the last comment in the thread, `record-review` moves the review cursor only after a review was actually posted, and an icebox lookup that fails for any reason other than a 404 or 410 makes the PR an `error` instead of counting as no icebox label
  - Resolving a review thread and `update-branch` require the PR locator: a resolve looks up the PR the thread belongs to (when the write is enabled) and refuses a thread of another PR, and a branch update must act on the locator's PR; a repository host prefix is accepted only for the locator's own provider (`github.com` for GitHub, the configured host for GitLab)
  - A verdict record names the PR it covers (`pr`) and the merge guard refuses a verdict for another PR, even on the same head commit; the resolve-thread call must be exactly its two `-f` fields; a review API call needs an explicit `--method POST`; a push accepts only `-u`, `-q`, `-v`, and `-n` and needs the worktree's `origin` to be the PR's repository; adding and answering open questions run under a lock; and an issue named with `refs #N`, `related to #N`, or `part of #N` in the description is checked for the `icebox` label like a closing issue (`file-lock.mjs` holds the lock the ledger and the questions share)
  - `pr-team-manager` ends a run with a summary saved as `summary-<UTC timestamp>.md` and keeps `open-questions.json` in the state directory, so every open question keeps its number across runs (`question-add`, `question-answer`, `question-list`, `summary-write`)
- **collecting-theme-status**, **analyzing-theme-schedule** and **drafting-theme-status-comments** help status Release Themes on a build's GitHub Project
  - The collector reads open Theme issues, their Start/Target date organization issue fields, the recursive sub-issue tree, linked pull requests, and prior `📆` status comments; read-only
  - The analysis gives a first-pass verdict per theme with pull request insight and links, and suggests a new Target date on a sprint boundary
  - The drafting skill writes local comment files (close-out, in work on schedule, delayed with the Why/Impact template); nothing is posted to GitHub
  - **analyzing-theme-schedule** writes one verdict file per theme and ships `scripts/build-review-report.mjs` to merge them into the report; on-schedule requires evidence of active work, and undated themes with a closed sub-issue are analyzed too
  - **walking-through-theme-reviews** walks the user through each theme needing a decision one at a time and records `decisions.json`; it re-checks live state before each card (`scripts/refresh-theme-state.mjs`), requires a status comment when new dates fall in the current statusing window, and supports re-baselining not-started themes, descoping, won't-fix closes and follow-up actions
  - **analyzing-theme-schedule** also ships `scripts/assignee-activity.mjs`, which lists what each assignee closed since the theme's Start date (high-severity items flagged) so the review can show likely diversions of attention; not-started themes are flagged for a new Start and Target date
  - **drafting-theme-status-comments** ships `scripts/build-comments.mjs`, which builds comment text from `decisions.json` in a full (Why/Impact) or short style
  - **posting-theme-status-comments** applies approved decisions (comment, Start/Target date fields, close) with a dry-run default, `--only`, and an allowlist of three GraphQL mutations
  - `shared-resources/sprint-schedule.mjs` and `pds-sprint-schedule.csv` model the PDS EN sprint calendar and extend the cadence past the last CSV row, with offline tests in `shared-resources/test-sprint-schedule.mjs`
- **dependabot-alerts-triaging** now compares every alert with the issues in `NASA-PDS/outlaw-tracker` (new Step 1c and `scripts/check-tracked-issues.mjs`)
  - Matches by the alert URL in the issue body, CVE or GHSA id, and package name in the title, each together with the repository; repository names are matched by shorter forms (`wds` for `wds-react-legacy`), since issue titles are not consistent
  - Reports `tracked`, `tracked-closed` (alert still open after the issue was closed, so a possible recurrence or incomplete fix), `possible`, or `none`, with a confidence level and a flag when the issue was opened before the alert existed
  - Lists open tracker issues that no open alert points to, as candidates to update or close
  - The alert display now has a TRACKING block, and issue creation links to or reopens an existing issue instead of filing a duplicate
- **dependabot-alerts-triaging** now reports fix-PR status for every alert (new Step 1b and `scripts/check-fix-prs.mjs`)
  - Finds the open PR that fixes each alert using GitHub's alert-to-PR link, with a branch-name match marked `probable` when there is no link
  - Reports whether the PR is current with the repository's default branch (commits behind, from the compare API) and whether its checks pass, naming any failing checks
  - Flags PRs whose target version is below the alert's patched version or on a different major line (`insufficient-version`)
  - Explains alerts with no PR: Dependabot's own update error, or whether security updates are paused or disabled for the repository
  - Alerts that are no longer open are marked `unknown`, so a stale export is visible before triage
  - The alert display and recommendation now include a FIX PR block, and outlaw-tracker issues link the fix PR
- **generating-accomplishments** skill — Generate PDS EN accomplishment status reports from `activity.json` or via live `pds-activity` CLI collection
  - Accepts an existing `activity.json` or runs `pds-activity` (lasso-issues main branch) to collect fresh data
  - Asks clarifying questions before generating: reporting period label, audience, priority themes, scope, format
  - Groups accomplishments by PDS product team using embedded `pds-products.yaml` mapping
  - Organizes output by work stream: Core Data Services, Planetary Data Cloud, Web Modernization
  - Highlights core backbone products (⭐) and surfaces releases, breaking changes, and security fixes
  - Deduplicates issues and linked PRs; filters noise labels (duplicate, wontfix, icebox)
  - **"At a Glance" metrics dashboard** for stakeholder audience: bug/requirement/enhancement/task/theme/security/breaking-change counts, releases shipped, repositories active, must-have/should-have completion counts
  - **Summary by Work Stream** table: per-column breakdown of bugs, requirements, enhancements, tasks, and releases per work stream
  - Repos in `ignore: true` products (dependencies, node-products, archived_repositories, ops) fully excluded from all counts and bullets
  - Auto-refreshes `pds-products.yaml` from upstream if local copy is >30 days old
  - Closes [#23](https://github.com/NASA-PDS/pds-agent-skills/issues/23)

### Changed

- **🔄 Renamed `pds-github-skills` → `pds-agent-skills`** - Plugin name now matches the marketplace identifier
  - Install with: `/plugin install pds-agent-skills@pds-agent-skills`
  - All documentation updated

- **🔄 Merged `sonarcloud-skills` + `dependabot-skills` → `security-skills`** - Consolidated both security plugins into a single thematic plugin
  - New plugin name: `security-skills` (version 1.0.0)
  - Install with: `/plugin install security-skills@pds-agent-skills`
  - Contains all 5 security skills: sonarcloud-security-exporting, sonarcloud-security-triaging, sonarcloud-security-updating, dependabot-alerts-exporting, dependabot-alerts-triaging
  - Plugin count reduced from 3 to 2; skill count unchanged at 8
  - Updated README, CLAUDE.md, and marketplace.json

### Added

- **sonarcloud-security-triaging** skill - Analyze security issues and suggest triage decisions
  - Reads exported CSV from sonarcloud-security-exporting skill
  - Analyzes code context around each flagged security issue
  - Understands SonarCloud security rules and common false positive patterns
  - Suggests Action, Resolution, and Comment for each issue with reasoning
  - Identifies patterns like URI literals, test fixtures, dev code, example configurations
  - Groups similar issues for bulk triage efficiency
  - Generates recommendations CSV with confidence levels
  - Provides detailed rationale for each triage recommendation
  - Added to `sonarcloud-skills` plugin (version 2.0.0 → 3.0.0)

### Changed

- **🔄 SonarCloud Skills Renamed for Clarity** - Improved skill naming to reflect actual functionality
  - `sonarcloud-security-audit` → `sonarcloud-security-exporting` (exports data to CSV)
  - `sonarcloud-security-triage` → `sonarcloud-security-updating` (applies decisions back to SonarCloud)
  - New naming uses `sonarcloud-*` prefix for namespace grouping and easy discovery
  - All skill descriptions updated to clarify export/triage/update workflow
  - Documentation updated across README, CLAUDE.md, and skill files
  - Workflow now clear: export → triage → update

- **sonarcloud-security-triaging** - Added token usage tracking to metrics
  - Tracks cumulative token usage across entire triage session
  - `tokenUsage.total` field added to JSON metrics schema
  - Token usage displayed in TRIAGE_METRICS.md dashboard
  - Helps monitor AI processing cost and complexity for budgeting
  - Enables efficiency analysis across different triage sessions

### Added

- **creating-pds-pull-requests** skill - Create GitHub pull requests in NASA-PDS repositories
  - Auto-detects current repository and branch from git context
  - Intelligent base branch detection (main/master/develop)
  - Uses cached NASA-PDS official PR template (7-day refresh)
  - Auto-links to related issues with `Closes #123` syntax
  - Supports reviewer and assignee assignment
  - Applies appropriate labels based on PR type (feature, bugfix, hotfix, refactor, docs, chore)
  - Includes AI assistance disclosure (NASA-PDS requirement)
  - Draft PR support for work-in-progress changes
  - Breaking change detection and documentation requirements
  - Security sanitization warnings for PII and credentials
  - Comprehensive validation: uncommitted changes, commits ahead, branch pushed status
  - Large PR warnings (>50 files or >20 commits)
  - Helper scripts: `detect-context.mjs` (auto-detect git state), `cache-pr-template.mjs` (template caching)
  - Added to `pds-github-skills` plugin (version 2.0.0 → 2.1.0)

### Changed

- **🔄 Plugin Marketplace Restructure** - Reorganized into logical plugin groupings under `pds-agent-skills` marketplace
  - **Marketplace name**: Changed from `pds-marketplace` to `pds-agent-skills`
  - **Plugin grouping**: Organized 5 skills into 2 thematic plugins:
    - `pds-github-skills`: Release notes generation + pull request creation + GitHub issue creation
    - `sonarcloud-skills`: Security audit + security triage
  - Each plugin uses the `skills` field to specify its subset of skills
  - Both plugins share the same `./static/marketplace/` source directory
  - Users install plugins by theme: `/plugin install pds-github-skills@pds-agent-skills`
  - Updated all documentation with new marketplace and plugin names
  - Version bumped to 2.0.0 to reflect new plugin architecture
- **📁 Repository Reorganization** - Moved all skills to `static/marketplace/skills/` structure
  - Organized skills under unified marketplace directory
  - Maintains clean separation of marketplace content from documentation
  - Facilitates future additions (agents, hooks, commands)
  - Updated marketplace.json paths to point to new location
  - Added README in `static/marketplace/` explaining organization

### Added

- **🆕 Plugin Marketplace** - Transformed repository into official Claude Code plugin marketplace
  - Created `.claude-plugin/marketplace.json` catalog for easy distribution
  - Added `plugin.json` manifests to all 4 plugins
  - Users can now install with `/plugin marketplace add NASA-PDS/pds-agent-skills`
  - Automatic version management and updates
  - Follows official Anthropic plugin marketplace specification
- **sonarcloud-security-audit** plugin - Audit SonarCloud security issues for NASA PDS repositories
  - Scans all projects in nasa-pds organization for security vulnerabilities and hotspots
  - Exports to CSV with triage columns (severity, status, rule, component, line, URL)
  - Automatic pagination for large result sets (500 items per page)
  - Rate limiting and retry logic with exponential backoff
  - Priority suggestions based on severity (BLOCKER/CRITICAL highlighted)
  - Direct links to SonarCloud UI for each issue
  - Helper script: `fetch-security-issues.mjs` with comprehensive error handling
- **sonarcloud-security-triage** plugin - Apply triage decisions to SonarCloud security issues
  - Reads CSV with triage decisions (Action, Resolution, Comment, Reviewer columns)
  - Bulk updates security hotspots (TO_REVIEW → REVIEWED with SAFE/FIXED resolution)
  - Bulk updates vulnerabilities (OPEN → confirm/falsepositive/wontfix/resolve)
  - Dry-run mode to preview changes before applying
  - Comprehensive error handling and progress tracking
  - Automatic retry logic with rate limiting (429 responses)
  - Detailed summary with success/failure counts
  - Helper script: `apply-triage.mjs` with idempotent operations
- **creating-pds-issues** plugin - Creates GitHub issues in NASA-PDS repositories using official templates
  - 6 template types: Bug, I&T Bug, Feature Request, Task, Vulnerability, Release Theme
  - Auto-detection of current repository from git remote (origin → upstream fallback)
  - Security-first with comprehensive PII/credential sanitization guidance
  - Template caching (7-day refresh) to minimize GitHub API calls
  - Configurable assignee via `PDS_ISSUE_ASSIGNEE` environment variable

### Changed

- **🔄 Installation Method** - Plugin marketplace is now the recommended installation method
  - Updated README.md with plugin marketplace installation as primary method
  - Manual installation (git clone/submodule) moved to "Alternative" section
  - Added plugin management commands documentation
- Updated README.md with plugin terminology (skills → plugins)
- Updated README.md table to show 2 plugins with 4 active production skills
- Updated README.md badges to reflect plugin marketplace structure
- Updated CLAUDE.md with all 4 active plugins and SonarCloud integration details
- Deprecated SKILLS_CATALOG.md (moved to backup/) in favor of README.md plugin listing
- Enhanced Security & Compliance use case with triage workflow
- Updated repository structure documentation to include sonarcloud-security-triage

### Removed

- **pds-status-reporter** and **pds-rdd-generator** skills moved to `backup/` directory (not production-ready)

## [1.0.0] - 2024-11-06

### Added

- **SKILLS_CATALOG.md** - Comprehensive browsable catalog of all available skills with:
  - Detailed descriptions and use cases for each skill
  - Organization by category, use case, and work stream
  - Status indicators for skill maturity
  - Quick install instructions
  - Shared resources documentation
- **MARKETPLACE_SETUP.md** - Complete guide for configuring repository as a discoverable skills marketplace
  - GitHub topics and discoverability configuration
  - Repository settings recommendations
  - Issue template examples
  - Promotion and maintenance strategies
- **Marketplace badges** in README.md:
  - Skills count badge
  - License badge
  - Claude Code compatibility badge
- **Skills catalog link** prominently featured in README.md
- **Skills overview table** in README.md for quick reference
- **generating-release-notes** skill - Generates structured GitHub release notes with breaking change detection, categorization, and upload
- **Shared resources** for cross-skill use:
  - `shared-resources/pds-labels.yaml` - Canonical PDS label definitions

### Changed

- Transformed repository into browsable skills marketplace
- Updated README.md with catalog-first approach and marketplace badging
- Reorganized available skills section for better discoverability

### Infrastructure

- Repository structure designed for Claude Code automatic skill discovery
- Support for both project-level (`.claude/skills/`) and personal (`~/.claude/skills/`) installations
- Git submodule support for easier updates
