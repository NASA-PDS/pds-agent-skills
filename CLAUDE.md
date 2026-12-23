# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Repository Overview

This repository is a Claude Code plugin marketplace (`pds-agent-skills`) for NASA's Planetary Data System (PDS). The marketplace distributes 2 plugins grouping 9 skills by workflow theme:
- **pds-agent-skills**: Release notes generation + accomplishment reporting + GitHub issue creation + pull request creation
- **security-skills**: SonarCloud security export + triage + update + Dependabot alert export + triage

Skills are reusable AI agents that perform specialized tasks within the Claude Code CLI environment. There are no build commands, tests, or compilation steps - this is a documentation and configuration repository.

## Skills Architecture

### What is a Skill?

Skills are defined by `SKILL.md` files with YAML frontmatter and detailed instructions. Structure:

```
skill-name/
├── SKILL.md              # Main skill definition with frontmatter and instructions
├── scripts/              # Optional: Node.js scripts for complex operations
├── resources/            # Optional: Configuration files (YAML/JSON)
└── additional files/     # Optional: Templates, documentation, references
```

**SKILL.md anatomy:**
```yaml
---
name: skill-name
description: Brief description triggering the skill
---
# Full instructions for Claude Code to execute the skill
```

### Plugin Architecture

**Marketplace:** `pds-agent-skills`
**Location:** All skills in `static/marketplace/skills/` directory; agents in `static/marketplace/agents/` (one `AGENT.md` per agent)

#### Plugin 1: pds-agent-skills

GitHub workflow automation for NASA PDS

**1. generating-release-notes** - Generates structured GitHub release notes
- Categorizes PRs/issues by labels (Breaking → Highlights → New → Improvements → Fixes → Security → etc.)
- **Critical rule:** Breaking changes ALWAYS appear first with ⚠️ warning
- Requires GitHub CLI (`gh`) for optional upload to releases
- Label mapping: `generating-release-notes/label-mapping.md`

**2. creating-pds-issues** - Creates GitHub issues using NASA-PDS templates
- Supports 6 template types: Bug, I&T Bug, Feature, Task, Vulnerability, Release Theme
- Auto-detects repository from git remote (origin → upstream fallback)
- Security-first with PII/credential sanitization
- Template caching (7-day refresh) to minimize API calls
- Requires GitHub CLI (`gh`) and Node.js v18+ for caching scripts

**3. generating-accomplishments** - Generates PDS EN accomplishment status reports
- Accepts an existing `activity.json` or runs `pds-activity` CLI (lasso-issues main branch) to collect fresh data
- Asks clarifying questions before generating: reporting period, audience, priority themes, scope, format
- Groups accomplishments by PDC account using the `work_area` of each product in the embedded `pds-products.yaml`: Platform Engineering (PDC Platform Engineering), Node Support (PDC Node Support), CloudOps (PDC Cloud Operations), plus Cybersecurity (PDS Cybersecurity)
- Account assignment order: (a) product `work_area`; (b) for shared repos, the Work Area of the parent theme issue (org issue field, via `gh api graphql`); (c) otherwise an **Unassigned** section — never guessed
- Cloud/AWS work from repos outside the accounts goes in a "Related Cloud-Adjacent Work" section
- Highlights core backbone products (⭐), releases, breaking changes, and security fixes
- Deduplicates issues and PRs; filters noise labels (duplicate, wontfix, icebox)
- "At a Glance" table with per-account counts
- Requires `GITHUB_TOKEN` (if running pds-activity) and Python 3.10+ with `lasso-issues` installed

**4. creating-pds-pull-requests** - Creates GitHub pull requests in NASA-PDS repositories
- Auto-detects current repository and branch from git context
- Intelligent base branch detection (main/master/develop)
- Uses cached NASA-PDS official PR template (7-day refresh)
- Auto-links to related issues with `Closes #123` syntax
- Supports reviewer/assignee assignment and label management
- Includes AI assistance disclosure (NASA-PDS requirement)
- Draft PR support for work-in-progress
- Breaking change detection and documentation requirements
- Security-first with PII/credential sanitization
- Helper scripts: `detect-context.mjs`, `cache-pr-template.mjs`
- Requires GitHub CLI (`gh`) and Node.js v18+

#### Plugin 2: security-skills

Security vulnerability workflow automation for NASA PDS (SonarCloud + Dependabot)

**4. sonarcloud-security-exporting** - Exports SonarCloud security issues
- Fetches all vulnerabilities and security hotspots from nasa-pds organization
- Exports to JSON (recommended — includes code snippets and rule details) or CSV
- Skips projects for repositories in `ignore: true` products of `NASA-PDS/.github` `conf/pds-products.yaml` (override with `--include-ignored`)
- Automatic pagination for large result sets (500 items per page)
- Rate limiting and retry logic with exponential backoff
- Requires SonarCloud API token and Node.js v18+
- Helper script: `scripts/fetch-security-issues.mjs`

**5. sonarcloud-security-triaging** - Analyzes security issues and suggests triage decisions
- Reads exported JSON (recommended) or CSV and analyzes each security issue
- Examines code context around flagged lines
- Identifies false positive patterns (test fixtures, URIs, dev code)
- Suggests Action, Resolution, and Comment for each issue with reasoning
- Groups similar issues for bulk triage efficiency
- Generates triage recommendations JSON with confidence levels
- Helps distinguish true positives from false positives

**6. sonarcloud-security-updating** - Applies triage decisions to SonarCloud
- Reads JSON (recommended) or CSV with triage decisions
- Bulk updates security hotspots (TO_REVIEW → REVIEWED with SAFE/FIXED resolution)
- Bulk updates vulnerabilities (OPEN → confirm/falsepositive/wontfix/resolve)
- Dry-run mode to preview changes before applying
- Requires SonarCloud API token with admin permissions and Node.js v18+
- Helper script: `scripts/apply-triage.mjs`

**7. dependabot-alerts-exporting** - Exports GitHub Dependabot alerts
- Fetches all open dependency vulnerability alerts from nasa-pds organization via GitHub API
- Exports to JSON with CVE ID, CVSS score, affected package, version range, fix version, manifest path, and advisory URL
- Supports filtering by severity, state, ecosystem, and single repository
- Skips repositories in `ignore: true` products of `NASA-PDS/.github` `conf/pds-products.yaml` (override with `--include-ignored`) and lists repos that are in no product
- Automatic pagination, rate limiting, and retry logic
- Requires `GITHUB_TOKEN` with `security_events` scope and Node.js v18+
- Helper script: `scripts/fetch-dependabot-alerts.mjs`

**8. dependabot-alerts-triaging** - Analyzes Dependabot alerts and suggests triage decisions
- Reads exported JSON and analyzes each CVE in PDS context
- Assesses exploitability: is the vulnerable code path reachable?
- Groups identical CVEs across multiple repos for bulk triage efficiency
- Reports per alert whether a fix PR is open, whether it is current with the default branch, and whether its checks pass
- Compares each alert with the issues in `NASA-PDS/outlaw-tracker` so existing tracking is linked, not duplicated
- Recommends action: fix, tolerable_risk, inaccurate, no_bandwidth
- Creates GitHub issues in `NASA-PDS/outlaw-tracker` for confirmed HIGH/CRITICAL vulnerabilities
- Generates updated JSON with `triage` fields populated
- Tracks token usage in metrics
- Helper scripts: `scripts/check-fix-prs.mjs`, `scripts/check-tracked-issues.mjs`, `scripts/dismiss-alerts.mjs`

#### Release theme scheduling skills

Monthly status review of Release Themes on a build's GitHub Project (for example NASA-PDS project 34). Start date and Target date are **organization issue fields** (read with `issueFieldValues`), not project fields. Themes are issues of Issue Type `Theme`. The skills form a pipeline; the first three are read-only or write local files only.

**9. collecting-theme-status** - Collects open themes whose Start date has passed, the recursive sub-issue tree, linked PRs, and prior `📆 MM/YYYY status:` comments to JSON
- Helper script: `scripts/collect-theme-status.mjs`
- Requires `GITHUB_TOKEN` with `read:project` and Node.js v18+

**10. analyzing-theme-schedule** - First-pass verdict per theme (complete, on-schedule, at-risk, overdue, needs-human), PR insight, links, suggested new Target date on a sprint boundary
- Fans out one subagent per theme at run time (no agent definition file)
- Helper script: `scripts/sprint-info.mjs`

**11. drafting-theme-status-comments** - Drafts close-out, on-schedule, or delayed (Why/Impact template) comments as local files
- Status month rule: day 25 or later is the current month, day 10 or earlier is the previous month, otherwise ask
- Unresolved `[HUMAN: ...]` placeholders mean a draft is not ready to post

**12. walking-through-theme-reviews** - Walks the user through each theme needing a decision (overdue, at-risk, needs-dates, needs-human) one at a time with links, evidence and a suggested action; records `decisions.json`
- Writes nothing to GitHub and never marks a decision approved
- Helper script: `scripts/refresh-theme-state.mjs` (live state before each card; themes can be closed or re-dated while a review is under way)
- Rules: every question carries full URLs; not-started themes get a new Start/Target; dates that fall in the current statusing window require a status comment; assignee activity (`analyzing-theme-schedule/scripts/assignee-activity.mjs`) suggests the likely Why

**13. posting-theme-status-comments** - Applies the user's approved decisions: posts the `📆` comment, sets Start/Target date issue fields, closes completed themes
- Dry run by default; `--apply` writes only `approved: true` decisions; `--only` limits to one theme; mutations are limited to `addComment`, `closeIssue`, `setIssueFieldValue`
- Helper script: `scripts/post-theme-status.mjs`

`analyzing-theme-schedule` also ships `scripts/build-review-report.mjs`, which merges the per-theme verdict files into the report.

Shared: `shared-resources/sprint-schedule.mjs` + `pds-sprint-schedule.csv` (PDS EN sprint calendar, extended past the last CSV row; tests in `test-sprint-schedule.mjs`).

#### PR swarm (skill plus agents)

Works the open pull request queue on GitHub and the PDS GitLab. The skill is in `static/marketplace/skills/`; the agents are in `static/marketplace/agents/<name>/AGENT.md` and are registered under the `agents` array of `static/data/registry.json`. The swarm installs as one plugin, `pr-swarm`, declared in the registry's `bundles` array: it lists its `skills` and `agents`, and the generator emits a single plugin entry with `skills: ./skills/<name>` and `agents: ./agents/<name>/AGENT.md` (Claude Code requires a `.md` path). Entries with `bundled_in` stay on the website and in the zips but are not listed as separate plugins. A bundle member without `bundled_in` (`terraform-conventions`, which is also used outside the swarm) stays installable on its own and is also part of the bundle. Install with `/plugin install pr-swarm --marketplace NASA-PDS/pds-agent-skills`. `dependencies` in the registry lists what an agent needs and is not copied to `marketplace.json`.

**14. triaging-open-prs** - Read-only triage of open, non-bot PRs and MRs into routes (merge, review, update, update-branch, request-changes, ping-author, nudge-draft, hold, escalate-human, skip, error)
- Helper script: `scripts/triage-prs.mjs`; flags `--me`, `--me-gitlab`, `--stale-days`, `--no-gitlab`, `--out`, `--keep-open-file`; GitLab host from `--gitlab-host` or `PR_SWARM_GITLAB_HOST`
- Review conversations: every Copilot or developer thread must be resolved by a fix, or a rationale then resolve, before a merge (standard R1); a PR with an open one is in "Request changes". The swarm approves, including an approved PR blocked on a required review, only when certain, and otherwise comments that it will wait for a human approval
- Held PRs: a PR on an `icebox` issue is held with one comment asking for the ticket to be updated; the verifier verdict `hold` covers a PR waiting on an external release
- The manager writes `summary-<UTC timestamp>.md` and keeps `open-questions.json` in the state directory, so open questions keep their numbers across runs (`scripts/open-questions.mjs`)
- `SKILL.md` is the contract shared by the agents: routes, merge gate, approval rules, review/update loop (2 round trips), draft nudge, per-PR ledger under `PR_SWARM_STATE_DIR`
- `standards.md` is the versioned PR/commit standards checklist read by `pr-verifier`; a draft expected to move to the PDS development guidelines repository
- Never bypasses branch protection; release PRs, infrastructure repositories, and all GitLab merges escalate to the user; dry run is the default
- Merging: the swarm may approve another author's PR but merges only the user's own, unless the user started the run with `PR_SWARM_MERGE_OTHERS=1` (agents never set it); `perform --class merge` and `guard-merge` refuse the merge with exit code 15, `merge-allowed` checks it beforehand, and such PRs are reported as "approved, waiting for your go-ahead to merge"
- Scope: only repositories of PDS EN products (`pds-products.yaml`; not `ignore: true` products, forks, or unknown ones) are worked or written to; `scripts/scope.mjs` loads and caches the file, `perform` and `guard-merge` refuse out-of-scope writes, and `--products-file` or `PR_SWARM_PRODUCTS_FILE` give an offline copy
- `pr-update` may push small, cleared fixes to someone else's PR in the PR's own repository (verifier `pass` or `fix` for the current head, manager sign-off, tests pass); `perform --class push` checks the verdict and that the refspec starts from `HEAD`, and refuses a contributor's fork PR: the swarm never pushes to a fork, it comments, reviews, and asks the author for the fixes
- Copilot is requested as a reviewer once per head (`--kind copilot-request`, the one exact `requested_reviewers` call) on every non-draft PR from a person that the swarm reviews (route `review` or `request-changes`, in-scope GitHub repository) when Copilot has not reviewed the head (the review's commit is compared with the head, read from GraphQL) and is not already requested
- Reminders: `review-reminder` after 7 idle days (`--reping-days`), at most three per request, then `should-remind` exits 14 and the manager asks the user; the ledger commands also include `get-record` for one PR's record

**Agents** (run `claude --agent pr-triage`; subagents cannot start subagents, so the orchestrator must be the main-thread agent): `pr-triage` (orchestrator), `pr-review` (code-review skill, assess and submit modes), `pr-verifier` (issue match, test evidence, standards; read-only), `pr-update` (fixes in an isolated worktree), `pr-team-manager` (audits and answers, escalates numbered questions to the user)

**Tests:** `npm test` runs `node --test tests/*.test.mjs` (Node 18 or newer, no dependencies), and `.github/workflows/tests.yml` runs it on every pull request. Each test group is named for the issue whose acceptance criteria it checks: #74 triage classifier and merge gate, #75 agent definition and `standards.md` lint, #76 bundle generation, #78 ledger, write gating, and its command line (`scripts/ledger.mjs`, `scripts/ledger-cli.mjs`), #79 nudge window (`scripts/nudge-window.mjs`) and reminders, plus scope (`scripts/scope.mjs`) and the gaps the live runs found. Fixtures in `tests/fixtures/` are sanitized `gh` and `glab` payloads and a stand-in `pds-products.yaml`, with placeholder names and hosts. Add a test with each change to a merge-gate rule, the ledger, the generator, or an agent reference.

**Note:** Additional experimental/deprecated skills may be found in `backup/` directory.

## Shared Resources

**static/marketplace/skills/shared-resources/pds-labels.yaml** - Canonical PDS GitHub label definitions
- Used by multiple skills for consistent label interpretation
- Defines semantics for priority, severity, type, status labels
- Centrally located for all marketplace plugins

**static/marketplace/skills/shared-resources/products-config.mjs** - Parser for `NASA-PDS/.github` `conf/pds-products.yaml`
- Imported by the Dependabot and SonarCloud exporter scripts via `../../shared-resources/products-config.mjs`
- `create-marketplace-zips.js` adds `shared-resources/` beside the skill folder in the zip of any skill whose scripts reference it

## Key Workflows

### Adding a New Skill

**IMPORTANT — generated file, do not hand-edit `marketplace.json`:**
`static/data/registry.json` is the single hand-authored source of truth.
`.claude-plugin/marketplace.json` is **generated** from it by `src/conf/generate-marketplace.js`.
A CI check diffs both files after regenerating and fails if they diverge — the only correct fix is to edit `registry.json` and run `node src/conf/generate-marketplace.js` (or `npm run prebuild`), then commit both outputs.

1. Create directory: `static/marketplace/skills/<skill-name>/` (use gerund form: `generating-*`, `processing-*`, `creating-*`)
2. Create `SKILL.md` with:
   - YAML frontmatter (`name`, `description`)
   - Comprehensive instructions for autonomous execution
   - Input/output specifications
   - Style rules and edge cases
3. Add supporting resources as needed (scripts/, resources/, templates/)
4. **Edit `static/data/registry.json` only** — add a skill entry to the `"skills"` array with `name`, `displayName`, `description`, `category`, `tags`, `example`, `lastUpdated` fields. Do NOT manually edit `.claude-plugin/marketplace.json`; the generator overwrites it.
5. **Run `node src/conf/generate-marketplace.js`** to regenerate `.claude-plugin/marketplace.json` from the updated registry. Commit both changed files together.
6. Update README.md "Available Plugins & Skills" section with table entry
7. Update CHANGELOG.md following [Keep a Changelog](https://keepachangelog.com/en/1.0.0/)
8. Update this CLAUDE.md file to include the new skill in "Plugin Architecture"

### Creating a New Plugin Group

To create a new thematic plugin (e.g., "pds-infrastructure-skills"):

1. Add skills to `static/marketplace/skills/` as described above
2. Add a new plugin entry to `.claude-plugin/marketplace.json`:
   - Set `name` to the plugin identifier (e.g., "pds-infrastructure-skills")
   - Set `source` to `"./static/marketplace/"`
   - List skill paths in `skills` array (e.g., `["./skills/new-skill-1", "./skills/new-skill-2"]`)
3. Update all documentation to reference the new plugin

## PDS Context

### Label System Philosophy

PDS uses GitHub labels for categorization and prioritization:

**Type labels:**
- `backwards-incompatible` / `breaking-change` - Breaking changes (major version bump)
- `security` - Security vulnerabilities
- `requirement` - New feature user stories
- `enhancement` - Improvements to existing features
- `bug` - Bug fixes
- `theme` - Release Themes (planned stakeholder priorities)

**Priority labels (optional):**
- `p.must-have` / `p.should-have` / `p.could-have`

**Status labels (exclusion):**
- `duplicate` / `invalid` / `wontfix` / `icebox` - Excluded from reports

**Planning labels (NOT excluded):**
- `sprint-backlog` / `release-backlog` / `B##.#` (build tracking) / `i&t.*` (testing)

Complete definitions: `shared-resources/pds-labels.yaml`

### GitHub CLI Requirements

Skills use GitHub CLI (`gh`) for GitHub operations:
```bash
# Verify authentication
gh auth status

# Re-authenticate if needed
gh auth login

# Check rate limits (5000/hour when authenticated)
gh api rate_limit
```

### Work Streams

PDS organizes work into three streams:
1. **Core Data Services** - Registry, validation, data dictionaries
2. **Web Modernization** - Websites, design system, CMS
3. **Planetary Data Cloud** - Cloud migration, infrastructure

### SonarCloud Integration

PDS uses SonarCloud for code quality and security scanning:
- **Organization**: `nasa-pds`
- **API Authentication**: Requires `SONARCLOUD_TOKEN` environment variable
- **Token Generation**: https://sonarcloud.io/account/security
- **API Documentation**: https://sonarcloud.io/web-api
- **Permissions Needed**:
  - Read access for security audits
  - Administer Security Hotspots + Administer Issues for triage operations

## Documentation Standards

- **CHANGELOG.md**: [Keep a Changelog](https://keepachangelog.com/en/1.0.0/) format
- **Versioning**: [Semantic Versioning](https://semver.org/spec/v2.0.0.html)
- **Skill descriptions**: Must be clear enough for Claude Code to auto-invoke based on user requests

## AI Session History

This repository tracks AI-assisted development sessions in `docs/history/`.

### Session Documentation

When Claude Code works on this repository, session summaries are automatically saved to:
- **Location**: `docs/history/YYYY-MM-DD-brief-description.md`
- **Purpose**: Track changes, decisions, and context over time
- **Format**: Includes task description, changes made, token usage, and next steps

This helps with:
- 🕐 Understanding project evolution over time
- 👥 Onboarding new team members
- 🔍 Finding when and why changes were made
- 💡 Learning from past approaches and solutions

### Viewing History

```bash
# List all AI sessions chronologically
ls -lt docs/history/

# View recent sessions
cat docs/history/2026-*.md

# Search for specific topics
grep -r "authentication" docs/history/
```

### Token Budget Awareness

Session histories include token usage to help monitor:
- Complexity of tasks undertaken
- Efficiency of approaches
- When to break large tasks into smaller sessions
