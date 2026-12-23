# PDS Pull Request and Commit Standards

Version: 0.2.0 (draft)

This is a draft checklist read by the `pr-verifier` agent. It is expected to move to the PDS developer handbook repository (`pds-dev-handbook`). Until then the plugin reads this pinned copy; when the handbook publishes the standards, update this file from it and bump the version above. Section 10, review conversations, is a general rule for every PDS repository and belongs in the handbook's git-and-pr guidance.

Each item has an ID so findings can cite it, and a severity:

- **BLOCK**: the PR must not merge until this is satisfied.
- **WARN**: report it in the review; it does not stop a merge.
- **FIX**: mechanical and safe for `pr-update` to correct without the author (title wording, missing issue link syntax, template sections, typos, documentation gaps).

Sources: the organization pull request template, the PDS Engineering Node wiki (Git and GitHub Guide, Issue Tracking, Release Notes Guide, Java Code Style Guide, Java Exceptions Gotcha, Markdown Guidelines, Software Docs Guide, Dependabot PR), and the Python and Java template repositories.

## 1. Pull request title and description

| ID | Check | Severity |
|---|---|---|
| T1 | The title is user-friendly: it says what was fixed or added from the user's point of view, because titles become the release notes. Example: "New --everyN flag for spot checking every nth file", not "As a user, I want...". | FIX |
| T2 | The title starts with a verb or a clear noun phrase and is not a branch name, ticket number alone, or "WIP". | FIX |
| T3 | The description fills in the template sections: Summary, AI Assistance Disclosure, Test Data and/or Report, Related Issues. Placeholder comments left unedited count as not filled in. | FIX |
| T4 | The AI Assistance Disclosure has one option checked and an estimated percentage when AI was used. | WARN |
| T5 | The Summary adds information not already in the commit messages, or is omitted when the commits describe the change fully. | WARN |

## 2. Issue traceability and requirement match

| ID | Check | Severity |
|---|---|---|
| I1 | The PR links a valid GitHub issue (`fixes #N`, `resolves #N`, `refs #N`; `NASA-PDS/repo#N` across repositories). | FIX if the issue is identifiable, otherwise BLOCK |
| I2 | The change does what the issue, bug report, or requirement says. Read the issue body, acceptance criteria (Given/When/Then), and labels (`bug`, `enhancement`, `requirement`, `security`, `breaking-change`), then compare them with the diff. | BLOCK |
| I3 | Every acceptance criterion is addressed, or the PR states which are deferred and where they are tracked. | BLOCK |
| I4 | The diff contains no unrelated changes (formatting sweeps, drive-by refactors) that the issue does not call for. | WARN |
| I5 | A bug fix includes a test that fails without the fix and passes with it, or explains why that is not possible. | BLOCK for code changes |
| I6 | A change labeled `breaking-change` or `backwards-incompatible`, or one that alters a public API, states the break and the migration path. | BLOCK |
| I7 | No linked issue is labeled `icebox`. A PR on an icebox issue is held, and the swarm comments once asking for the ticket to be updated to reflect the state before the PR moves. | BLOCK |

## 3. Test evidence

Evidence may live in the PR description or in PR comments. Passing CI alone is not evidence: confirm the tests exercise the changed code.

| ID | Check | Severity |
|---|---|---|
| E1 | Code changes include one of: new or updated automated tests covering the change; a documented manual procedure with its results; screenshots or logs of a successful run. | BLOCK |
| E2 | Automated tests cover new logic and its edge cases, not only the happy path. This is a judgment about the change: there is no minimum coverage number, and the developer handbook will decide whether to set one. | BLOCK for code changes |
| E3 | Test data is accurate and representative of real PDS4 scenarios for the logic being tested. | WARN |
| E4 | If the PR states it was not tested, the rationale is given and is credible for the change type. | BLOCK for code changes, WARN otherwise |
| E5 | Documentation-only, configuration-only, and comment-only changes do not require tests; missing evidence is reported as a warning. | WARN |
| E6 | Infrastructure changes include plan output (for Terraform, `terraform plan` or `terragrunt plan`) or a statement that the change is not applied by the PR. | BLOCK for infrastructure code |
| E7 | A code change from an outside contributor (an author whose association with the organization is not member or owner) that lacks tests is returned to the author with a request to add them. The swarm never writes tests for an outside contributor's PR. | BLOCK |

## 4. Commits

From the Git and GitHub Guide.

| ID | Check | Severity |
|---|---|---|
| C1 | The subject completes "If applied, this commit will ...": imperative mood, capitalized, no trailing period. | WARN |
| C2 | The subject is 72 characters or fewer; the body is separated by a blank line and wrapped at 72. | WARN |
| C3 | The body explains what and why, not how, when the change is not trivial. | WARN |
| C4 | Commits that refer to issues use autolinked references. | WARN |
| C5 | No stray files: build output, IDE files, local configuration, credentials, large binaries. | BLOCK |
| C6 | No Claude or other AI attribution trailers or signatures that the swarm or Claude adds to commit messages. A `Co-authored-by` trailer that GitHub Copilot's coding agent adds to its own commits is accurate authorship and is not a violation; the AI Assistance Disclosure (T4) covers it. | FIX |

## 5. Documentation

| ID | Check | Severity |
|---|---|---|
| D1 | README, wiki, or inline documentation (Sphinx, Javadoc, docstrings) is updated for user-visible behavior, options, or configuration the PR changes. | FIX |
| D2 | Markdown uses real headings, not bold text standing in for headings; cross-references use autolinks. | FIX |
| D3 | The repository keeps the standard documentation pages: Installation, Usage, Developer, Support. | WARN |
| D4 | `CHANGELOG.md` is edited only where the repository maintains it by hand; generated changelogs are left alone. | WARN |
| D5 | Documentation describes the current state of the system, not its history. | FIX |

## 6. Security and secrets

| ID | Check | Severity |
|---|---|---|
| S1 | The Secrets Detection check passed and the diff exposes no keys, tokens, credentials, or PII. | BLOCK |
| S2 | A changed `.secrets.baseline` only adds reviewed false positives. | BLOCK if it hides a real secret |
| S3 | A public repository contains no real infrastructure values: account IDs, VPC, subnet, or AMI IDs, SSM parameter paths, ARNs, hostnames, IP ranges, CI identifiers, profile names, usernames, or email addresses. Generic placeholders are used instead. | BLOCK |
| S4 | SonarCloud reports no new High or Critical findings. Read the severities and the coverage of the new code from SonarCloud's public API for the PR (with `curl`, see the verifier); a count in a bot comment is not enough. When the API cannot be read or the project does not exist, S4 is unconfirmed: a warning with the reason, never a pass. | BLOCK |
| S5 | Strings passed to AWS resources (descriptions, names, tags) are ASCII only. | FIX |

## 7. Code quality

| ID | Check | Severity |
|---|---|---|
| Q1 | Java follows the Google Java Style Guide. Python passes `flake8` (PEP 8, Google docstrings, line length 120) and `mypy`. | WARN, BLOCK if the CI lint check fails |
| Q2 | No broad exception handling: code does not throw or catch the base exception type (`Exception`, `RuntimeException`, `Error`, bare `except`, JavaScript `Error`) except at a top-level process boundary, where the full exception and stack trace are logged first. Java code that must catch `Exception` rethrows `RuntimeException` first. | BLOCK |
| Q3 | Python uses `logging.getLogger(__name__)`, not `print()`, for runtime output. | WARN |
| Q4 | New behavior does not break downstream dependencies or API contracts. | BLOCK |
| Q5 | Dependency changes use the pessimistic operator (`~=`) where the repository already does, and automated tests validate the upgrade. | WARN |

## 8. Terraform and infrastructure

Applies when the PR touches a `terraform/` directory or `.tf`, `.hcl` files. Load the `terraform-conventions` skill and run the repository's validator (`scripts/validate_terraform.py`).

| ID | Check | Severity |
|---|---|---|
| X1 | The validator ran and every Must-Have failure is resolved or recorded in a reviewed `.tfvalidate-ignore` entry. | BLOCK |
| X2 | Shared or singleton CDS resources (Cognito, CloudFront, organization-wide IAM roles, shared security groups) are changed only in `pdc-cds-infra`. | BLOCK |
| X3 | `modules/` stays flat and no module is a thin wrapper around one resource. | WARN |
| X4 | New cross-component outputs are published under `/pds/<component>/...` in SSM, and consumers read from the published parameter. | BLOCK |
| X5 | Resource and variable names are meaningful. | WARN |
| X6 | Apply authenticates through OIDC or an assumed role, and IAM policy changes are least privilege. | BLOCK |

## 9. Branching and release

| ID | Check | Severity |
|---|---|---|
| B1 | The PR targets the repository's default branch unless the issue names another base. | BLOCK |
| B2 | Release candidates and release branches (`release/<version>`) are handled by a human, never by the swarm. | BLOCK for the swarm |
| B3 | The branch is current with its base before merge. | FIX |

## 10. Review conversations

A general rule for every PDS repository. A conversation is a review thread opened by Copilot or by a developer.

| ID | Check | Severity |
|---|---|---|
| R1 | Every review conversation is resolved before the PR merges: by an update that addresses it, or by a rationale posted on the thread, followed by resolving the thread. A PR with an unresolved conversation is in "Request changes", and a PR that is not gets one Request changes review that names the pending conversations. A low-severity Copilot thread is handled by R2. | BLOCK |
| R2 | A low-severity Copilot thread that is still open is answered with a short rationale and resolved; it does not block the PR on its own. | WARN |
| R3 | A conversation that cannot be resolved because the answer is unclear, or the fix is outside what the updater may change, stays open and goes to the user as a numbered question. The PR stays in "Request changes" until it is resolved. | BLOCK |

## Verdict format

The verifier returns one record per PR:

```json
{
  "pr": "owner/repo#number",
  "standardsVersion": "0.2.0",
  "headSha": "the head commit this verdict covers",
  "verdict": "pass | fix | block | hold",
  "findings": [
    {"id": "E1", "severity": "BLOCK", "evidence": "what was seen, with a link", "fixable": false}
  ],
  "warnings": [{"id": "T4", "evidence": "what was seen, with a link"}],
  "passed": ["I1", "S1"],
  "waitingFor": "only with hold: what the PR is waiting for",
  "notes": "optional: a caveat that fits no finding, such as a check that could not be run"
}
```

- `pass`: no BLOCK findings and no FIX findings.
- `fix`: only FIX findings remain; send to `pr-update`.
- `block`: at least one BLOCK finding that needs the author; request changes.
- `hold`: nothing the author or the updater can do now, because the PR waits for something outside it, such as a release of a dependency. `waitingFor` says what. The swarm comments once saying what it waits for, does not send the PR to `pr-update`, and checks it again on the next run.

Rules for the record:

- `headSha` is the head commit the verifier looked at. A verdict covers only that commit, and the merge gate rejects a verdict whose `headSha` is not the PR's current head.
- Every finding and warning carries exactly one standard ID. A problem that touches several standards is listed as several findings, never as "I2/I3" or "E1 to E6".
- `warnings` holds the WARN items and `passed` the IDs that were checked and are fine.
- `notes` is optional free text, one short string, for a caveat that is not a finding (for example that SonarCloud could not be read, so S4 is unconfirmed). It is checked to be a string and the merge gate and the push check ignore it. A finding goes under `findings`, never into `notes`.
- A finding that applies to the whole PR and not to one line of code (missing tests, a missing description) names no file and line: its evidence says what is missing.
- A `block` verdict always wins over a reviewer's `minor-fixes`: the PR gets changes requested, not a formatting push.

WARN findings appear in the review comment in every case.
