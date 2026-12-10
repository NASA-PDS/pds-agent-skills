// Per-PR ledger and write gating for the PR swarm.
//
// - Ledger: a JSON file per PR under $PR_SWARM_STATE_DIR (default $HOME/.pr-swarm) that records
//   the last commit seen, comments posted, and review/update round trips, so a rerun never
//   repeats a comment.
// - Write gate: every write (comment, update-branch, push, review, approval, merge) goes through
//   one function. A write class that is not enabled is a dry run: the runner is never called.
// - Merge guard: rejects --admin and any PR that is not a GitHub, non-release, non-infra PR
//   routed to `merge`.

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, open, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { isInfraRepo, isReleasePr } from './triage-prs.mjs';

export class LedgerError extends Error {}
export class MergeGuardError extends Error {}
export class UnknownWriteClassError extends Error {}
export class WriteShapeError extends Error {}

export const WRITE_CLASSES = ['comment', 'update-branch', 'push', 'review', 'approval', 'merge'];
export const COMMENT_KINDS = [
  'stale-nudge', 'ping-author', 'review', 'approval', 'update-summary', 'icebox-notice', 'hold-notice', 'approval-pending',
  'thread-reply',
];

const REPO_RE = /^[\w.-]+(\/[\w.-]+)+$/;
const PROVIDERS = new Set(['github', 'gitlab']);

export function stateDir(env = process.env) {
  return env.PR_SWARM_STATE_DIR ?? path.join(env.HOME ?? homedir(), '.pr-swarm');
}

/**
 * The ledger file of one PR. The repository is URL-encoded into a single directory name, which is injective:
 * a plain replacement of `/` is not, because `_` is a valid repository character, so `a/b__c` and `a__b/c`
 * would share one ledger.
 */
export function ledgerPath(dir, provider, repo, number) {
  if (!PROVIDERS.has(provider)) throw new LedgerError(`Unknown provider: ${provider}`);
  if (!REPO_RE.test(repo) || repo.split('/').some((seg) => seg === '.' || seg === '..')) {
    throw new LedgerError(`Invalid repository path: ${repo}`);
  }
  if (!Number.isInteger(number) || number <= 0) throw new LedgerError(`Invalid PR number: ${number}`);
  return path.join(dir, provider, encodeURIComponent(repo), `${number}.json`);
}

const LOCK_STALE_MS = 10 * 60 * 1000; // a crashed run's lock is taken over after this long
const GUARD_STALE_MS = 30 * 1000; // the reclaim guard is held for milliseconds, so a much older one is a crashed run's
const LOCK_WAIT_MS = 30 * 1000;
const LOCK_POLL_MS = 50;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Create a file exclusively, writing the owner's token into it. False when the file already exists. */
async function createExclusive(file, token) {
  let handle;
  try {
    handle = await open(file, 'wx');
  } catch (err) {
    if (err.code === 'EEXIST') return false;
    throw err;
  }
  try {
    await handle.writeFile(token);
  } finally {
    await handle.close();
  }
  return true;
}

const statOrNull = (file) => stat(file).catch((err) => {
  if (err.code === 'ENOENT') return null;
  throw err;
});

/**
 * Take over a lock that went stale. Removing the stale lock and creating the new one are not one atomic step, so
 * a process that saw the lock go stale could remove a live lock that another process had created in the meantime.
 * A guard file, created exclusively, serializes reclaims: under it the lock is looked at again, and it is removed
 * only when it is still the very file that was seen stale (same modification time, still older than the limit).
 * The new lock is created before the guard is released, so no second reclaim can interleave.
 * @param {string} lockFile
 * @param {number} observedMtimeMs the modification time of the lock when it was seen stale
 * @param {string} token the caller's ownership token, written into the new lock
 * @param {() => number} [now]
 * @returns {Promise<boolean>} true when the caller now holds the lock
 */
export async function reclaimStaleLock(lockFile, observedMtimeMs, token, now = Date.now) {
  const guardFile = `${lockFile}.reclaim`;
  if (!(await createExclusive(guardFile, token))) {
    // Someone else is reclaiming. A guard that has outlived any reclaim belongs to a crashed run.
    const guard = await statOrNull(guardFile);
    if (guard && now() - guard.mtimeMs > GUARD_STALE_MS) await rm(guardFile, { force: true });
    return false;
  }
  try {
    const current = await statOrNull(lockFile);
    if (current) {
      const stillTheStaleLock = current.mtimeMs === observedMtimeMs && now() - current.mtimeMs > LOCK_STALE_MS;
      if (!stillTheStaleLock) return false; // another run replaced it: it is live, leave it alone
      await rm(lockFile, { force: true });
    }
    return await createExclusive(lockFile, token);
  } finally {
    await rm(guardFile, { force: true });
  }
}

/** Read a PR's ledger file, or an empty ledger when none exists. */
async function readLedgerData(file, pr) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return {
      pr, lastSeenSha: null, lastReviewedSha: null, lastRoute: null, lastRunAt: null, roundTrips: 0, comments: [],
    };
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    throw new LedgerError(`Ledger is not valid JSON: ${file}`);
  }
  if (!Array.isArray(data.comments) || data.comments.some((c) => !COMMENT_KINDS.includes(c.kind))) {
    throw new LedgerError(`Ledger has an unknown or malformed comment entry: ${file}`);
  }
  return data;
}

export class Ledger {
  constructor(file, data) {
    this.file = file;
    this.data = data;
  }

  /** Load the ledger for a PR, or start an empty one when none exists. */
  static async load({ dir = stateDir(), provider, repo, number }) {
    const file = ledgerPath(dir, provider, repo, number);
    return new Ledger(file, await readLedgerData(file, `${repo}#${number}`));
  }

  /** Read the file again, so a decision made under the lock sees what other runs recorded. */
  async reload() {
    this.data = await readLedgerData(this.file, this.data.pr);
  }

  /**
   * Create the lock file exclusively, with an ownership token inside; wait while another run holds it, and take
   * over a stale one through `reclaimStaleLock`.
   */
  async acquireLock(deadline) {
    const lockFile = `${this.file}.lock`;
    const token = randomUUID();
    await mkdir(path.dirname(this.file), { recursive: true });
    for (;;) {
      if (await createExclusive(lockFile, token)) return { lockFile, token };
      const held = await statOrNull(lockFile);
      if (held && Date.now() - held.mtimeMs > LOCK_STALE_MS
        && await reclaimStaleLock(lockFile, held.mtimeMs, token)) {
        return { lockFile, token };
      }
      if (Date.now() > deadline) throw new LedgerError(`Timed out waiting for the ledger lock: ${lockFile}`);
      await sleep(LOCK_POLL_MS);
    }
  }

  /** Remove the lock only when it still carries this run's token, so a run never removes a lock it does not own. */
  async releaseLock({ lockFile, token }) {
    const owner = await readFile(lockFile, 'utf8').catch((err) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    if (owner === token) await rm(lockFile, { force: true });
  }

  /** Run fn while holding this PR's lock, so a check and the write it guards cannot interleave with another run. */
  async withLock(fn) {
    const lock = await this.acquireLock(Date.now() + LOCK_WAIT_MS);
    try {
      return await fn();
    } finally {
      await this.releaseLock(lock);
    }
  }

  /** A comment of the same kind for the same commit is never posted twice. */
  shouldPost(kind, sha) {
    if (!COMMENT_KINDS.includes(kind)) throw new LedgerError(`Unknown comment kind: ${kind}`);
    return !this.data.comments.some((c) => c.kind === kind && c.sha === sha);
  }

  /**
   * Whether a comment may be posted. A stale nudge is keyed on the PR's last activity, so it can repeat after a
   * comment or review that does not change the head commit; every other kind is keyed on its kind and commit.
   */
  canPost(kind, sha, activityAt) {
    if (kind !== 'stale-nudge') return this.shouldPost(kind, sha);
    if (activityAt === undefined || Number.isNaN(Date.parse(activityAt))) {
      throw new LedgerError('A stale-nudge needs the PR last activity time as an ISO time');
    }
    return this.shouldNudge(activityAt);
  }

  /** A stale nudge is posted again only after new activity, so none since the last nudge. */
  shouldNudge(lastActivityAt) {
    const nudges = this.data.comments.filter((c) => c.kind === 'stale-nudge');
    if (nudges.length === 0) return true;
    const lastNudge = nudges.map((c) => Date.parse(c.postedAt)).sort((a, b) => a - b).pop();
    return Date.parse(lastActivityAt) > lastNudge;
  }

  recordComment({ kind, sha, url, postedAt }) {
    if (!COMMENT_KINDS.includes(kind)) throw new LedgerError(`Unknown comment kind: ${kind}`);
    this.data.comments.push({ kind, postedAt, url: url ?? null, sha });
  }

  /** Advance the review cursor. Only a completed review moves it; triage runs use lastSeenSha instead. */
  recordReview(sha) {
    this.data.lastReviewedSha = sha;
  }

  recordRun({ sha, route, now }) {
    this.data.lastSeenSha = sha;
    this.data.lastRoute = route;
    this.data.lastRunAt = new Date(now).toISOString();
  }

  completeRoundTrip() {
    this.data.roundTrips += 1;
  }

  get roundTrips() {
    return this.data.roundTrips;
  }

  async save() {
    await mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    await writeFile(tmp, `${JSON.stringify(this.data, null, 2)}\n`);
    await rename(tmp, this.file);
  }
}

export const VERDICTS = ['pass', 'fix', 'block', 'hold'];
const FINDING_SEVERITIES = new Set(['BLOCK', 'WARN', 'FIX']);
const FINDING_ID_RE = /^[A-Z]\d+$/;

function assertSingleId(id, where) {
  if (typeof id !== 'string' || !FINDING_ID_RE.test(id)) {
    throw new LedgerError(`${where} must carry exactly one standard ID such as E1, not ${JSON.stringify(id)}; list a combined finding as separate findings`);
  }
}

/**
 * Check a verifier verdict record (see standards.md) and return the two values the merge gate needs.
 * A record names the head commit it covers (`headSha`), lists every finding under one standard ID, and may carry
 * `warnings` and `passed`. A `hold` verdict also says what the PR is waiting for (`waitingFor`).
 * @param {object} record
 * @returns {{verdict: string, headSha: string}}
 */
export function validateVerdict(record) {
  if (record === null || typeof record !== 'object') throw new LedgerError('A verdict record must be an object');
  if (!VERDICTS.includes(record.verdict)) throw new LedgerError(`A verdict is one of ${VERDICTS.join(', ')}, not ${JSON.stringify(record.verdict)}`);
  if (typeof record.headSha !== 'string' || record.headSha === '') {
    throw new LedgerError('A verdict record must name the head commit it covers (headSha)');
  }
  const findings = record.findings ?? [];
  for (const finding of findings) {
    assertSingleId(finding.id, 'A finding');
    if (!FINDING_SEVERITIES.has(finding.severity)) throw new LedgerError(`Finding ${finding.id} has an unknown severity ${JSON.stringify(finding.severity)}`);
  }
  for (const warning of record.warnings ?? []) assertSingleId(warning.id, 'A warning');
  if (record.passed !== undefined && (!Array.isArray(record.passed) || record.passed.some((p) => typeof p !== 'string' || p === ''))) {
    throw new LedgerError('passed must be a list of standard IDs');
  }
  const severities = new Set(findings.map((f) => f.severity));
  if (record.verdict === 'pass' && (severities.has('BLOCK') || severities.has('FIX'))) {
    throw new LedgerError('A pass verdict cannot carry a BLOCK or FIX finding');
  }
  if (record.verdict === 'fix' && (severities.has('BLOCK') || !severities.has('FIX'))) {
    throw new LedgerError('A fix verdict carries FIX findings and no BLOCK finding');
  }
  if (record.verdict === 'block' && !severities.has('BLOCK')) throw new LedgerError('A block verdict carries at least one BLOCK finding');
  if (record.verdict === 'hold' && !(typeof record.waitingFor === 'string' && record.waitingFor.trim() !== '')) {
    throw new LedgerError('A hold verdict says what the PR is waiting for (waitingFor)');
  }
  return { verdict: record.verdict, headSha: record.headSha };
}

/**
 * Throw unless this invocation is allowed to merge this record.
 * @param {{command: string, args: string[]}} invocation
 * @param {object} record a classified triage record (output of classify)
 */
export function guardMerge(invocation, record) {
  const argv = [invocation.command, ...(invocation.args ?? [])];
  if (argv.some((a) => /^--admin\b/.test(a))) throw new MergeGuardError('--admin is never allowed');
  if (invocation.command !== 'gh' || argv[1] !== 'pr' || argv[2] !== 'merge') {
    throw new MergeGuardError('Only `gh pr merge` may merge');
  }
  if (record.provider !== 'github') throw new MergeGuardError('GitLab merges always go to the user');
  if (isReleasePr(record)) throw new MergeGuardError('Release PRs are never merged by the swarm');
  if (isInfraRepo(record.repo)) throw new MergeGuardError('Infrastructure repositories are never merged by the swarm');
  if (record.route !== 'merge') throw new MergeGuardError(`Route is ${record.route}, not merge`);
  if (record.verifierVerdict !== 'pass') {
    throw new MergeGuardError('A passing pr-verifier verdict for the current head is required to merge');
  }
  // A pass from an earlier head says nothing about the commits since, so the verdict must name this head.
  if (!record.verifierHead || record.verifierHead !== record.head) {
    throw new MergeGuardError('The pr-verifier verdict covers a different commit than the current head');
  }
  // The command must target exactly the PR that was classified, in the squash form, with no other flags.
  const expected = ['gh', 'pr', 'merge', String(record.number), '--repo', record.repo, '--squash'];
  if (argv.length !== expected.length || argv.some((a, i) => a !== expected[i])) {
    throw new MergeGuardError(`The merge command must be exactly: ${expected.join(' ')}`);
  }
}

// The commands each write class may run. Anything else is rejected, so a class cannot be used to run
// a different kind of write, and in particular a merge can only ever run as the merge class.
const CLASS_COMMANDS = {
  comment: [['gh', 'pr', 'comment'], ['gh', 'issue', 'comment'], ['glab', 'mr', 'note']],
  'update-branch': [['gh', 'pr', 'update-branch'], ['glab', 'mr', 'rebase']],
  push: [['git', 'push']],
  review: [['gh', 'pr', 'review'], ['gh', 'api'], ['glab', 'mr', 'note']],
  approval: [['gh', 'pr', 'review'], ['glab', 'mr', 'approve']],
  merge: [['gh', 'pr', 'merge']],
};
const REVIEW_API_PATH_RE = /^repos\/[^/]+\/[^/]+\/pulls\/\d+\/(reviews|comments)(\/\d+\/replies)?$/;
// Options and refspecs that overwrite or delete remote refs: --force*, --delete, --prune, --mirror,
// a `+src:dst` forced refspec, and a `:dst` refspec with an empty source (which deletes dst).
const FORCEFUL_PUSH_ARG_RE = /^(-f|--force.*|--delete|-d|--prune|--mirror|\+.*|:.*)$/;
const APPROVE_FLAGS = new Set(['--approve', '-a']);
const NON_APPROVE_REVIEW_FLAGS = new Set(['--request-changes', '-r', '--comment', '-c']);

const startsWith = (argv, prefix) => prefix.every((part, i) => argv[i] === part);

/** `git -C <dir> push` is the same command as `git push` run somewhere else. */
function withoutGitDirectory(argv) {
  return argv[0] === 'git' && argv[1] === '-C' ? ['git', ...argv.slice(3)] : argv;
}

function looksLikeMerge(argv) {
  return startsWith(argv, ['gh', 'pr', 'merge']) || startsWith(argv, ['glab', 'mr', 'merge'])
    || argv.some((a) => /\/merge$/.test(a));
}

/**
 * Throw unless the command is one this write class may run.
 * @param {string} writeClass
 * @param {{command: string, args: string[]}} invocation
 */
export function assertCommandMatchesClass(writeClass, invocation) {
  const argv = withoutGitDirectory([invocation.command, ...(invocation.args ?? [])]);
  if (writeClass !== 'merge' && looksLikeMerge(argv)) {
    throw new WriteShapeError(`A merge may only run as the merge class, not ${writeClass}`);
  }
  if (!CLASS_COMMANDS[writeClass].some((prefix) => startsWith(argv, prefix))) {
    throw new WriteShapeError(`The ${writeClass} class does not allow: ${argv.slice(0, 3).join(' ')}`);
  }
  if (writeClass === 'push' && argv.slice(2).some((a) => FORCEFUL_PUSH_ARG_RE.test(a))) {
    throw new WriteShapeError('A push never forces, deletes, prunes, mirrors, or rewrites history');
  }
  if (startsWith(argv, ['gh', 'api'])) assertReviewApiCall(argv);
  if (startsWith(argv, ['gh', 'pr', 'review'])) assertReviewAction(writeClass, argv);
}

/**
 * The one GraphQL mutation the swarm may run: resolving a review thread it has answered. Agents pass this exact
 * text as `-f query=...` together with `-f id=<thread id>`.
 */
export const RESOLVE_THREAD_QUERY = 'mutation($id: ID!) { resolveReviewThread(input: {threadId: $id}) { thread { isResolved } } }';

/**
 * True when the command is the resolve-thread mutation. Resolving a thread that is already resolved changes
 * nothing, so it needs no ledger key; every other review write does.
 */
export function isResolveThreadInvocation(invocation) {
  const argv = [invocation.command, ...(invocation.args ?? [])];
  return startsWith(argv, ['gh', 'api', 'graphql']) && argv.includes(`query=${RESOLVE_THREAD_QUERY}`);
}

/** The thread id a resolve-thread invocation passes (`-f id=<thread id>`), or null when it has none. */
export function resolveThreadId(invocation) {
  const arg = (invocation.args ?? []).find((a) => /^id=\S+$/.test(a));
  return arg === undefined ? null : arg.slice('id='.length);
}

/** `gh api graphql` is allowed only for the resolve-thread mutation above, with a thread id. */
function assertResolveThreadCall(argv) {
  const queries = argv.filter((a) => a.startsWith('query='));
  if (queries.length !== 1 || queries[0] !== `query=${RESOLVE_THREAD_QUERY}` || !argv.some((a) => /^id=\S+$/.test(a))) {
    throw new WriteShapeError('gh api graphql may only run the resolve-thread mutation, with a thread id');
  }
}

/** `gh api` may only POST to a pull request review or review comment, or resolve a review thread. */
function assertReviewApiCall(argv) {
  if (argv[2] === 'graphql') {
    assertResolveThreadCall(argv);
    return;
  }
  if (!argv.some((a) => REVIEW_API_PATH_RE.test(a))) {
    throw new WriteShapeError('gh api may only post to a pull request review or review comment');
  }
  const methods = argv.flatMap((a, i) => {
    if (a === '-X' || a === '--method') return [argv[i + 1]];
    if (a.startsWith('--method=')) return [a.slice('--method='.length)];
    return a.startsWith('-X') ? [a.slice(2)] : [];
  });
  if (methods.some((m) => String(m).toUpperCase() !== 'POST')) {
    throw new WriteShapeError('gh api may only use POST for a pull request review');
  }
}

/** Approving counts toward a merge, so it is its own class: `--approve` only under approval, never under review. */
function assertReviewAction(writeClass, argv) {
  const approves = argv.some((a) => APPROVE_FLAGS.has(a));
  const other = argv.some((a) => NON_APPROVE_REVIEW_FLAGS.has(a));
  if (writeClass === 'approval' && (!approves || other)) {
    throw new WriteShapeError('The approval class runs only gh pr review --approve');
  }
  if (writeClass === 'review' && approves) {
    throw new WriteShapeError('An approval runs only as the approval class, not review');
  }
}

const PROTECTED_BRANCH_RE = /^(main|master|develop|trunk|release\/.+|rc\/.+|hotfix\/.+)$/i;

/**
 * Throw unless a `git push` goes to the PR's own branch. The allowlist above only rejects forceful pushes, so
 * `git push origin main` would otherwise pass. A push is `git push [options] origin <branch>` or
 * `git push [options] origin HEAD:<branch>`, where <branch> is the PR record's head branch and not a protected branch.
 * Other commands are not pushes and are left to the class check.
 * @param {{command: string, args: string[]}} invocation
 * @param {{headRef?: string}} record the PR's triage record
 */
export function assertPushTarget(invocation, record) {
  const argv = withoutGitDirectory([invocation.command, ...(invocation.args ?? [])]);
  if (!startsWith(argv, ['git', 'push'])) return;
  const branch = record?.headRef;
  if (!branch) throw new WriteShapeError('A push needs the PR record (--record-file), so its target can be checked against the PR branch');
  if (PROTECTED_BRANCH_RE.test(branch)) throw new WriteShapeError(`A push never targets the protected branch ${branch}`);
  const [remote, refspec, ...extra] = argv.slice(2).filter((a) => !a.startsWith('-'));
  if (remote !== 'origin' || refspec === undefined || extra.length > 0) {
    throw new WriteShapeError('A push is `git push origin <PR branch>` or `git push origin HEAD:<PR branch>`');
  }
  const destination = refspec.includes(':') ? refspec.slice(refspec.indexOf(':') + 1) : refspec;
  if (destination !== branch && destination !== `refs/heads/${branch}`) {
    throw new WriteShapeError(`The push targets ${destination}, not the PR branch ${branch}`);
  }
}

const EXECUTABLE_BY_PROVIDER = { github: 'gh', gitlab: 'glab' };

const PUBLIC_HOSTS = ['github.com'];

/**
 * The host prefixes a repository may carry. Each provider accepts only its own: github.com for GitHub and the
 * configured host for GitLab, so a GitLab locator never accepts a `github.com/...` path as the same repository.
 * Without a provider, both are accepted.
 */
function hostsFor(provider, gitlabHost) {
  const gitlab = gitlabHost ? [gitlabHost.toLowerCase()] : [];
  if (provider === 'github') return PUBLIC_HOSTS;
  if (provider === 'gitlab') return gitlab;
  return [...PUBLIC_HOSTS, ...gitlab];
}

/**
 * A repository as `owner/name`: lower case, without a scheme or `.git`, and without one of the given host
 * prefixes. Any other prefix stays part of the path, so it can never be mistaken for the ledger's repository.
 */
function normalizeRepo(repo, hosts) {
  const value = String(repo).toLowerCase().replace(/^https?:\/\//, '').replace(/\.git$/, '');
  const host = hosts.find((h) => value.startsWith(`${h}/`));
  return host ? value.slice(host.length + 1) : value;
}

/** The PR a gh or glab command acts on, or null when the command does not name one. */
function commandTarget(argv) {
  const apiPath = argv.find((a) => REVIEW_API_PATH_RE.test(a));
  if (apiPath) {
    const [, repo, number] = apiPath.match(/^repos\/([^/]+\/[^/]+)\/pulls\/(\d+)/);
    return { repo, number: Number(number) };
  }
  const flag = argv.findIndex((a) => a === '--repo' || a === '-R');
  const inline = argv.find((a) => a.startsWith('--repo='));
  const repo = flag >= 0 ? argv[flag + 1] : inline?.slice('--repo='.length);
  const number = Number(argv[3]);
  return repo && Number.isInteger(number) && number > 0 ? { repo, number } : null;
}

/**
 * Throw unless a pull request command acts on the PR the ledger locator names. Without this, the
 * locator and the command can disagree, so the post lands on one PR and the record on another.
 * @param {{command: string, args: string[]}} invocation
 * @param {{repo: string, number: number}} locator
 * @param {{gitlabHost?: string}} [options] the configured GitLab host, the only host prefix accepted besides github.com
 */
export function assertTargetMatches(invocation, locator, { gitlabHost } = {}) {
  // `gh` acts on GitHub and `glab` on GitLab, so a command for one service can never be recorded under the other.
  const executable = EXECUTABLE_BY_PROVIDER[locator.provider];
  if (locator.provider !== undefined && invocation.command !== executable) {
    throw new WriteShapeError(`A ${locator.provider} pull request is acted on with ${executable}, not ${invocation.command}`);
  }
  const target = commandTarget([invocation.command, ...(invocation.args ?? [])]);
  if (!target) throw new WriteShapeError('The command must name the pull request it acts on, with its repository and number');
  const hosts = hostsFor(locator.provider, gitlabHost);
  const sameRepo = normalizeRepo(target.repo, hosts) === normalizeRepo(locator.repo, hosts);
  if (!sameRepo || target.number !== Number(locator.number)) {
    throw new WriteShapeError(`The command acts on ${target.repo}#${target.number}, not ${locator.repo}#${locator.number}`);
  }
}

/**
 * Build the single entry point for every write.
 * @param {{enabled?: Iterable<string>, runner: (inv: object) => Promise<string>}} options
 */
export function createWriteGate({ enabled = [], runner }) {
  const on = new Set(enabled);
  for (const w of on) {
    if (!WRITE_CLASSES.includes(w)) throw new UnknownWriteClassError(`Unknown write class: ${w}`);
  }
  return {
    enabled: on,
    async perform(writeClass, invocation, record) {
      if (!WRITE_CLASSES.includes(writeClass)) {
        throw new UnknownWriteClassError(`Unknown write class: ${writeClass}`);
      }
      if ([invocation.command, ...(invocation.args ?? [])].some((a) => /^--admin\b/.test(a))) {
        throw new MergeGuardError('--admin is never allowed');
      }
      assertCommandMatchesClass(writeClass, invocation); // checked in a dry run too, so a bad command shows up early
      if (writeClass === 'push') assertPushTarget(invocation, record);
      if (!on.has(writeClass)) return { executed: false, dryRun: true, invocation };
      if (writeClass === 'merge') guardMerge(invocation, record);
      const result = await runner(invocation);
      return { executed: true, dryRun: false, result };
    },
  };
}

/**
 * Post a comment at most once per kind and commit (a stale nudge: once per stretch of activity), and record it
 * in the ledger. In a dry run nothing is posted and nothing is recorded.
 * @param {string} [activityAt] the PR's last activity time; required for a stale-nudge
 * @param {() => number} [completedAt] the clock, read after the post. The recorded time is then never earlier than
 *   the comment itself, so the swarm's own nudge is not counted as new activity that earns another nudge.
 */
export async function postComment({
  gate, ledger, kind, sha, invocation, record, now, writeClass = 'comment', activityAt, completedAt,
}) {
  // The check, the post, and the record happen under one lock, and the ledger is re-read inside it, so two
  // runs on the same PR cannot both see "not posted yet" and both post.
  return ledger.withLock(async () => {
    await ledger.reload();
    if (!ledger.canPost(kind, sha, activityAt)) return { executed: false, skipped: 'already-posted' };
    const outcome = await gate.perform(writeClass, invocation, record);
    if (outcome.executed) {
      const postedAt = new Date(completedAt ? completedAt() : now).toISOString();
      ledger.recordComment({ kind, sha, url: String(outcome.result ?? '').trim(), postedAt });
      await ledger.save();
    }
    return outcome;
  });
}
