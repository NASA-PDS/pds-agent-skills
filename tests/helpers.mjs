import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeGithub, normalizeGitlab } from '../static/marketplace/skills/triaging-open-prs/scripts/triage-prs.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const MARKETPLACE = path.join(ROOT, 'static', 'marketplace');
export const SKILL_DIR = path.join(MARKETPLACE, 'skills', 'triaging-open-prs');
export const AGENTS_DIR = path.join(MARKETPLACE, 'agents');
/** A stand-in for pds-products.yaml: the tests' example repositories are products, a few others are not. */
export const PRODUCTS_FIXTURE = path.join(ROOT, 'tests', 'fixtures', 'pds-products.yaml');

export function readJson(...segments) {
  return JSON.parse(readFileSync(path.join(...segments), 'utf8'));
}

const github = readJson(ROOT, 'tests', 'fixtures', 'github-prs.json');
const gitlab = readJson(ROOT, 'tests', 'fixtures', 'gitlab-mrs.json');

export const NOW = Date.parse(github.now);
export const GITHUB_CASE_NAMES = Object.keys(github.cases);
export const GITHUB_SEARCH_LISTING = github.searchListing;
export const GITLAB_SEARCH_LISTING = gitlab.searchListing;

/** Normalized GitHub record for a named fixture case. */
export function githubRecord(
  name, repo = 'example-org/example-app', verifiedBaseMerges = new Set(), unresolvedThreads = 0, extras = {},
) {
  return normalizeGithub(repo, { ...github.base, ...github.cases[name] }, verifiedBaseMerges, unresolvedThreads, extras);
}

/** Normalized GitHub record for a named fixture case, with fields of the raw `gh pr view` payload replaced. */
export function githubRecordPatched(name, patch, repo = 'example-org/example-app', extras = {}) {
  return normalizeGithub(repo, { ...github.base, ...github.cases[name], ...patch }, new Set(), 0, extras);
}

/** Normalized GitLab record for the recorded merge request, with optional patches. */
export function gitlabRecord({ mr = {}, detail = {}, approvals = {} } = {}) {
  const f = gitlab.approvedAndMergeable;
  return normalizeGitlab({ ...f.mr, ...mr }, { ...f.detail, ...detail }, { ...f.approvals, ...approvals });
}

export const OPTIONS = { me: 'me-user', meGitlab: 'me-gitlab-user', staleDays: 14, now: NOW };
/** Triage options for a run by the author of the fixture PRs, so the records are the user's own (`mine: true`). */
export const OWN = { ...OPTIONS, me: 'alice-dev' };
