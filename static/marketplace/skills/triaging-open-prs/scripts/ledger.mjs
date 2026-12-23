// Per-PR ledger and write gating for the PR swarm.
//
// - Ledger: a JSON file per PR under $PR_SWARM_STATE_DIR (default $HOME/.pr-swarm) that records
//   the last commit seen, comments posted, and review/update round trips, so a rerun never
//   repeats a comment.
// - Write gate: every write (comment, update-branch, push, review, approval, merge) goes through
//   one function. A write class that is not enabled is a dry run: the runner is never called.
// - Merge guard: rejects --admin and any PR that is not a GitHub, non-release, non-infra PR
//   routed to `merge`.

import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { acquireFileLock, releaseFileLock, withFileLock } from './file-lock.mjs';
import { isBotLogin, isInfraRepo, isReleasePr } from './triage-prs.mjs';

export class LedgerError extends Error {}
export class MergeGuardError extends Error {}
/**
 * A merge of another author's PR was asked for, but the user did not start the run with PR_SWARM_MERGE_OTHERS=1.
 * It is a refusal of its own kind (exit code 15), not a failed check: the PR may be fine, and merging it is the user's call.
 */
export class MergeNeedsOptInError extends MergeGuardError {}
export class UnknownWriteClassError extends Error {}
export class WriteShapeError extends Error {}

export const WRITE_CLASSES = ['comment', 'update-branch', 'push', 'review', 'approval', 'merge'];
export const COMMENT_KINDS = [
  'stale-nudge', 'ping-author', 'review', 'approval', 'update-summary', 'icebox-notice', 'hold-notice', 'approval-pending',
  'thread-reply', 'review-reminder', 'copilot-request',
];

// A reminder follows the swarm's own request to an author: a Request changes review, or a ping about failing checks
// or a conflict. It is sent after this many days without a new commit or reply, at most three times, and then the
// question goes to the user instead of another ping.
const REMINDER_REQUEST_KINDS = ['review', 'ping-author'];
export const DEFAULT_REPING_DAYS = 7;
export const MAX_REMINDERS = 3;
const DAY_MS = 24 * 60 * 60 * 1000;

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

// The lock itself lives in file-lock.mjs, shared with the open questions.
export { reclaimStaleLock } from './file-lock.mjs';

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

  /** Take this PR's lock (see file-lock.mjs): wait while another run holds it, and take over a stale one. */
  async acquireLock(deadline) {
    return acquireFileLock(`${this.file}.lock`, deadline);
  }

  /** Release a lock this run holds; a lock that carries another run's token is left alone. */
  async releaseLock(lock) {
    await releaseFileLock(lock);
  }

  /** Run fn while holding this PR's lock, so a check and the write it guards cannot interleave with another run. */
  async withLock(fn) {
    return withFileLock(`${this.file}.lock`, fn);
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
  canPost(kind, sha, activityAt, { now, repingDays } = {}) {
    if (kind === 'review-reminder') {
      if (activityAt === undefined || Number.isNaN(Date.parse(activityAt))) {
        throw new LedgerError('A review-reminder needs the PR last activity time as an ISO time');
      }
      return this.reminderState({ lastActivityAt: activityAt, now: now ?? Date.now(), repingDays }).action === 'remind';
    }
    if (kind !== 'stale-nudge') return this.shouldPost(kind, sha);
    if (activityAt === undefined || Number.isNaN(Date.parse(activityAt))) {
      throw new LedgerError('A stale-nudge needs the PR last activity time as an ISO time');
    }
    return this.shouldNudge(activityAt);
  }

  /**
   * Whether the author of this PR is due a reminder of the swarm's own request.
   * - `none`: the swarm has made no request on this PR.
   * - `wait`: the author acted after the swarm's last comment, or the idle period has not passed yet.
   * - `remind`: no new commit or reply for `repingDays` since the swarm's last comment, and fewer than three reminders
   *   have followed this request.
   * - `escalate`: the same, but the three reminders are used up. The user decides; the swarm does not ping again.
   * A new request (a review or a ping) starts the count again. The activity time is the PR's `updatedAt`, which the
   * swarm's own comment moves too, so comments are recorded after they are posted and compared with `>`.
   * @param {{lastActivityAt: string, now: number, repingDays?: number}} input
   * @returns {{action: string, reminders: number, since: string|null, idleDays: number}}
   */
  reminderState({ lastActivityAt, now, repingDays = DEFAULT_REPING_DAYS }) {
    if (!(Number.isFinite(repingDays) && repingDays > 0)) throw new LedgerError('repingDays must be a positive number');
    const times = (kinds) => this.data.comments.filter((c) => kinds.includes(c.kind)).map((c) => Date.parse(c.postedAt));
    const lastRequest = Math.max(...times(REMINDER_REQUEST_KINDS), -Infinity);
    if (lastRequest === -Infinity) return { action: 'none', reminders: 0, since: null, idleDays: 0 };
    const reminders = times(['review-reminder']).filter((t) => t > lastRequest).length;
    const lastSwarm = Math.max(lastRequest, ...times(['review-reminder']));
    const idleDays = Math.floor((now - lastSwarm) / DAY_MS);
    const base = { reminders, since: new Date(lastSwarm).toISOString(), idleDays };
    if (Date.parse(lastActivityAt) > lastSwarm || now - lastSwarm < repingDays * DAY_MS) return { action: 'wait', ...base };
    return { action: reminders < MAX_REMINDERS ? 'remind' : 'escalate', ...base };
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
 * Check a verifier verdict record (see standards.md) and return the values the merge gate needs.
 * A record names the PR it covers (`pr`, such as `owner/repo#12`) and the head commit (`headSha`), lists every
 * finding under one standard ID, and may carry `warnings` and `passed`. A `hold` verdict also says what the PR is
 * waiting for (`waitingFor`).
 * @param {object} record
 * @returns {{verdict: string, headSha: string, pr: string}}
 */
export function validateVerdict(record) {
  if (record === null || typeof record !== 'object') throw new LedgerError('A verdict record must be an object');
  if (typeof record.pr !== 'string' || !/^\S+#\d+$/.test(record.pr)) {
    throw new LedgerError('A verdict record must name the PR it covers (pr), such as owner/repo#12');
  }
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
  // Free text for a caveat that is not a finding. It is checked and otherwise ignored: no gate reads it.
  if (record.notes !== undefined && typeof record.notes !== 'string') throw new LedgerError('notes must be a string');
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
  return { verdict: record.verdict, headSha: record.headSha, pr: record.pr };
}

/**
 * Whether the user started the run with merging of other authors' PRs turned on: `PR_SWARM_MERGE_OTHERS=1`, exactly.
 * The user sets it when starting the swarm, like PR_SWARM_WRITES; an agent never sets or changes it.
 */
export function mergeOthersEnabled(env = process.env) {
  return env.PR_SWARM_MERGE_OTHERS === '1';
}

/**
 * Throw unless the swarm may merge this PR. The user's own PRs follow the usual gate. Another author's PR is merged
 * only when the user turned that on at the start of the run; the swarm may approve it either way. A record that does
 * not say whose PR it is counts as another author's.
 * @param {{mine?: boolean, repo?: string, number?: number}} record the PR's triage record
 * @param {boolean} mergeOthers the opt-in
 */
export function assertMergeAllowedForAuthor(record, mergeOthers) {
  if (record.mine === true || mergeOthers) return;
  throw new MergeNeedsOptInError(
    `A merge of another author's PR (${record.repo}#${record.number}) needs PR_SWARM_MERGE_OTHERS=1 at the start of the run; `
    + 'the PR is approved at most, and the merge is left to the user');
}

/**
 * Throw unless this invocation is allowed to merge this record.
 * @param {{command: string, args: string[]}} invocation
 * @param {object} record a classified triage record (output of classify)
 * @param {{mergeOthers?: boolean}} [options] `mergeOthers`: the user started the run with PR_SWARM_MERGE_OTHERS=1
 */
export function guardMerge(invocation, record, { mergeOthers = false } = {}) {
  const argv = [invocation.command, ...(invocation.args ?? [])];
  if (argv.some((a) => /^--admin\b/.test(a))) throw new MergeGuardError('--admin is never allowed');
  if (invocation.command !== 'gh' || argv[1] !== 'pr' || argv[2] !== 'merge') {
    throw new MergeGuardError('Only `gh pr merge` may merge');
  }
  if (record.provider !== 'github') throw new MergeGuardError('GitLab merges always go to the user');
  // A record that says the repository is outside the PDS EN products never merges, whatever its route says.
  if (record.writesAllowed === false) {
    throw new MergeGuardError(`${record.repo} is not a PDS EN repository (${record.scope ?? 'out of scope'}); the swarm never writes there`);
  }
  if (isReleasePr(record)) throw new MergeGuardError('Release PRs are never merged by the swarm');
  if (isInfraRepo(record.repo)) throw new MergeGuardError('Infrastructure repositories are never merged by the swarm');
  assertMergeAllowedForAuthor(record, mergeOthers);
  if (record.route !== 'merge') throw new MergeGuardError(`Route is ${record.route}, not merge`);
  if (record.verifierVerdict !== 'pass') {
    throw new MergeGuardError('A passing pr-verifier verdict for the current head is required to merge');
  }
  // A pass from an earlier head says nothing about the commits since, so the verdict must name this head.
  if (!record.verifierHead || record.verifierHead !== record.head) {
    throw new MergeGuardError('The pr-verifier verdict covers a different commit than the current head');
  }
  // A verdict file also names its PR. Two PRs can share a head commit, so the head alone does not bind a verdict to one.
  const thisPr = `${record.repo}#${record.number}`;
  if (typeof record.verifierPr !== 'string' || record.verifierPr.toLowerCase() !== thisPr.toLowerCase()) {
    throw new MergeGuardError(`The pr-verifier verdict is for ${record.verifierPr ?? 'no PR'}, not ${thisPr}`);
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
// The one other `gh api` write: asking Copilot to review a pull request (see assertCopilotRequestCall).
const COPILOT_REQUEST_PATH_RE = /^repos\/[^/]+\/[^/]+\/pulls\/\d+\/requested_reviewers$/;
export const COPILOT_REVIEWER_FIELD = 'reviewers[]=copilot-pull-request-reviewer[bot]';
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
  // A comment is a new comment. Editing or deleting the last one is not, and the ledger would record it as a post.
  if (writeClass === 'comment' && argv.some((a) => /^--(edit-last|delete-last)(=|$)/.test(a))) {
    throw new WriteShapeError('A comment is posted as a new comment: --edit-last and --delete-last are not allowed');
  }
  if (startsWith(argv, ['gh', 'api'])) assertReviewApiCall(argv, writeClass);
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

/**
 * `gh api graphql` is allowed only as exactly `gh api graphql -f query=<the resolve mutation> -f id=<thread id>`
 * (the two fields in either order). Any other argument, such as `-X DELETE`, `--method`, `--input`, `--hostname`,
 * or another field, is rejected, so the call can do nothing but resolve one thread.
 */
function assertResolveThreadCall(argv) {
  const [first, second, third, fourth] = argv.slice(3);
  const isQuery = (a) => a === `query=${RESOLVE_THREAD_QUERY}`;
  const isId = (a) => /^id=\S+$/.test(a ?? '');
  const exact = argv.length === 7 && first === '-f' && third === '-f'
    && ((isQuery(second) && isId(fourth)) || (isId(second) && isQuery(fourth)));
  if (!exact) {
    throw new WriteShapeError('gh api graphql may only be `-f query=<the resolve-thread mutation> -f id=<thread id>`, with no other argument');
  }
}

// The only `gh api` options a swarm write uses. Anything else is rejected: `--hostname` would send the write to
// another host than the one the ledger records, `-H` can override the HTTP method, and `--paginate` or a template
// have no place in a single POST.
const GH_API_VALUE_FLAGS = new Set(['-X', '--method', '-f', '--raw-field', '-F', '--field', '--input', '-q', '--jq']);
const GH_API_PLAIN_FLAGS = new Set(['--silent']);
const GH_API_METHOD_FLAGS = new Set(['-X', '--method']);

/**
 * Read a `gh api` command the way gh does: the one positional argument is the endpoint, and every option is
 * either one of the allowed flags (with its value) or rejected.
 * @param {string[]} argv the whole command, starting with `gh api`
 * @returns {{positional: string[], methods: string[]}} the endpoint arguments and every method given
 */
export function parseGhApi(argv) {
  const rest = argv.slice(2);
  const positional = [];
  const methods = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (!arg.startsWith('-')) {
      positional.push(arg);
      continue;
    }
    // `--method=POST` and the attached short form `-XPOST` carry their value in the same token.
    let name = arg;
    let value;
    if (arg.startsWith('--') && arg.includes('=')) {
      name = arg.slice(0, arg.indexOf('='));
      value = arg.slice(arg.indexOf('=') + 1);
    } else if (!arg.startsWith('--') && arg.length > 2 && GH_API_VALUE_FLAGS.has(arg.slice(0, 2))) {
      name = arg.slice(0, 2);
      value = arg.slice(2);
    }
    if (GH_API_VALUE_FLAGS.has(name)) {
      if (value === undefined) {
        i += 1;
        value = rest[i];
      }
      if (value === undefined) throw new WriteShapeError(`gh api ${name} needs a value`);
      if (GH_API_METHOD_FLAGS.has(name)) methods.push(value);
    } else if (!GH_API_PLAIN_FLAGS.has(name)) {
      throw new WriteShapeError(`gh api option ${name} is not allowed; a swarm write may use only ${[...GH_API_VALUE_FLAGS, ...GH_API_PLAIN_FLAGS].join(', ')}`);
    }
  }
  return { positional, methods };
}

/**
 * `gh api` may only POST to a pull request review or review comment, or resolve a review thread. The endpoint is the
 * command's own positional argument, so a review-shaped path inside a form field or another option does not count.
 */
function assertReviewApiCall(argv, writeClass) {
  if (argv[2] === 'graphql') {
    assertResolveThreadCall(argv);
    return;
  }
  const { positional, methods } = parseGhApi(argv);
  if (positional.length === 1 && COPILOT_REQUEST_PATH_RE.test(positional[0])) {
    assertCopilotRequestCall(argv);
    return;
  }
  if (positional.length !== 1 || !REVIEW_API_PATH_RE.test(positional[0])) {
    throw new WriteShapeError('gh api may only post to a pull request review or review comment, and names exactly one endpoint');
  }
  // An approval is its own class, so a review posted through the API may not carry the APPROVE event as a field either.
  // (The payload file of `--input` is read and checked by `ghApiInputFile`'s caller.)
  if (writeClass !== 'approval' && argv.some((a) => /^event=APPROVE$/i.test(a))) {
    throw new WriteShapeError('An approval is posted under the approval class, not through a review API call');
  }
  // `gh api` reads (GET) unless told otherwise, so the POST must be explicit: a call with no method is a read.
  if (methods.length === 0 || methods.some((m) => String(m).toUpperCase() !== 'POST')) {
    throw new WriteShapeError('gh api may only POST to a pull request review, with an explicit --method POST');
  }
}

/**
 * True when the command asks Copilot to review a pull request: a `gh api` call to a pull request's
 * `requested_reviewers` endpoint. Such a call is recorded under the ledger kind `copilot-request`, once per head commit.
 */
export function isCopilotRequestInvocation(invocation) {
  const argv = [invocation.command, ...(invocation.args ?? [])];
  return startsWith(argv, ['gh', 'api']) && argv.slice(2).some((a) => COPILOT_REQUEST_PATH_RE.test(a));
}

/**
 * The Copilot request is exactly `gh api --method POST repos/<repo>/pulls/<n>/requested_reviewers
 * -f 'reviewers[]=copilot-pull-request-reviewer[bot]'`: one endpoint, an explicit POST, and that one reviewer. Any other
 * reviewer, a second field, or any other option is rejected, so the call can ask for nothing but Copilot's review.
 */
function assertCopilotRequestCall(argv) {
  const rest = argv.slice(2);
  const method = rest.filter((a, i) => (a === '--method' || a === '-X') && rest[i + 1] === 'POST').length;
  const field = rest.filter((a, i) => (a === '-f' || a === '--raw-field') && rest[i + 1] === COPILOT_REVIEWER_FIELD).length;
  const endpoint = rest.filter((a) => COPILOT_REQUEST_PATH_RE.test(a)).length;
  if (rest.length !== 5 || method !== 1 || field !== 1 || endpoint !== 1) {
    throw new WriteShapeError(`A review request may only be: gh api --method POST <repos/OWNER/REPO/pulls/N/requested_reviewers> -f '${COPILOT_REVIEWER_FIELD}', with no other argument or reviewer`);
  }
}

/**
 * Throw unless a Copilot review may be requested for this PR now: a GitHub PR the swarm reviews (route `review` or
 * `request-changes`), not a draft, not a bot's, in a repository the swarm serves, which Copilot has neither reviewed at
 * its current head nor been requested on already. The triage record carries these facts.
 */
export function assertCopilotRequestAllowed(record) {
  if (record.provider !== 'github' || !['review', 'request-changes'].includes(record.route) || record.isDraft === true
    || record.writesAllowed === false || isBotLogin(record.author)) {
    throw new WriteShapeError('Copilot is requested only for a non-draft GitHub PR from a person, in a repository the swarm serves, that is in the review or request-changes route');
  }
  if (record.copilotReviewedHead === true || record.copilotRequested === true) {
    throw new WriteShapeError('Copilot has already reviewed the current head or is already requested');
  }
}

/** The payload file a `gh api` command reads with `--input`, or null when it has none. */
export function ghApiInputFile(invocation) {
  const args = invocation.args ?? [];
  const i = args.findIndex((a) => a === '--input' || a.startsWith('--input='));
  if (i < 0) return null;
  return args[i].includes('=') ? args[i].slice('--input='.length) : (args[i + 1] ?? null);
}

/** Throw when a review payload carries the APPROVE event: only the approval class approves. */
export function assertReviewPayloadDoesNotApprove(payload) {
  if (payload && typeof payload === 'object' && String(payload.event ?? '').toUpperCase() === 'APPROVE') {
    throw new WriteShapeError('An approval is posted under the approval class: the review payload may not carry event APPROVE');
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
const ALLOWED_PUSH_OPTIONS = new Set(['-u', '--set-upstream', '-q', '--quiet', '-v', '--verbose', '-n', '--dry-run']);

/** The directory a `git -C <dir> push` runs in, or null when it runs in the current directory. */
export function pushDirectory(invocation) {
  return invocation.command === 'git' && invocation.args?.[0] === '-C' ? invocation.args[1] : null;
}

/**
 * The host and `owner/name` path of a git remote URL, lower case, without `.git`: the scp form
 * (`git@host:owner/name.git`) and the `https://` and `ssh://` forms, with or without credentials. Null when the
 * text is not a remote URL.
 */
export function parseRemoteUrl(url) {
  const text = String(url).trim();
  let host;
  let repoPath;
  const scp = text.match(/^(?:[^@\s/]+@)?([^:/\s]+):(?!\/\/)(.+)$/);
  if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    [, host, repoPath] = scp;
  } else {
    try {
      const parsed = new URL(text);
      host = parsed.hostname;
      repoPath = parsed.pathname;
    } catch (err) {
      if (!(err instanceof TypeError)) throw err;
      return null;
    }
  }
  const repo = repoPath.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/, '').toLowerCase();
  return host && repo ? { host: host.toLowerCase(), repo } : null;
}

/**
 * Throw unless the worktree's `origin` is the PR's own repository. A push to the PR's branch name is only the PR's
 * branch when the worktree it runs in points at the PR's repository, so the remote is checked as well.
 * @param {string} remoteUrl the URL of `origin` in the worktree the push runs in
 * @param {{provider?: string, repo?: string}} record the PR's triage record
 * @param {string} [gitlabHost] the configured GitLab host
 */
export function assertPushRemote(remoteUrl, record, gitlabHost) {
  const remote = parseRemoteUrl(remoteUrl);
  const expectedHost = record.provider === 'gitlab' ? gitlabHost?.toLowerCase() : 'github.com';
  // The swarm pushes only to a branch in the PR's own repository (a fork is never pushed to).
  const expectedRepo = String(record.repo).toLowerCase();
  if (!remote || !expectedHost || remote.host !== expectedHost || remote.repo !== expectedRepo) {
    const where = remote ? `${remote.host}/${remote.repo}` : 'an unreadable remote';
    throw new WriteShapeError(`origin in the worktree is ${where}, not ${expectedHost ?? 'a known host'}/${expectedRepo}`);
  }
}

/** True when the PR's branch is in another repository than the PR's own: a contributor's fork. */
export function isForkPr(record) {
  return record.isCrossRepository === true
    || (typeof record.headRepo === 'string' && typeof record.repo === 'string' && record.headRepo.toLowerCase() !== record.repo.toLowerCase());
}

/**
 * Throw unless a push to someone else's PR is backed by the verifier: a `pass` or a `fix` verdict (fix-only findings)
 * for the PR's current head. A `block` or `hold`, no verdict, or a verdict for another commit or PR is not enough, so
 * the swarm never pushes to a branch the verifier has not cleared. The user's own PRs need no verdict.
 */
function assertPushIsVerified(record) {
  if (!['pass', 'fix'].includes(record.verifierVerdict)) {
    throw new WriteShapeError(`A push to someone else's PR needs a pr-verifier verdict of pass or fix for its current head, not ${record.verifierVerdict ?? 'none'}`);
  }
  if (!record.verifierHead || record.verifierHead !== record.head) {
    throw new WriteShapeError("The pr-verifier verdict covers a different commit than the PR's current head");
  }
  const thisPr = `${record.repo}#${record.number}`;
  if (typeof record.verifierPr !== 'string' || record.verifierPr.toLowerCase() !== thisPr.toLowerCase()) {
    throw new WriteShapeError(`The pr-verifier verdict is for ${record.verifierPr ?? 'no PR'}, not ${thisPr}`);
  }
}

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
  // A contributor's fork is left strictly alone: the swarm comments and reviews, and the author makes the fixes.
  if (isForkPr(record)) {
    throw new WriteShapeError("This PR's branch is in a fork, which the swarm never pushes to: it is left to the author");
  }
  // Unknown ownership counts as someone else's PR, as it does for a merge.
  if (record.mine !== true) assertPushIsVerified(record);
  // Only these options. Anything else can push more than the one branch (--follow-tags, --tags, --all), push to a
  // different remote (--repo), or skip the hooks (--no-verify).
  const unsupported = argv.slice(2).find((a) => a.startsWith('-') && !ALLOWED_PUSH_OPTIONS.has(a));
  if (unsupported !== undefined) {
    throw new WriteShapeError(`The push option ${unsupported} is not allowed; a push may use only ${[...ALLOWED_PUSH_OPTIONS].join(', ')}`);
  }
  const [remote, refspec, ...extra] = argv.slice(2).filter((a) => !a.startsWith('-'));
  if (remote !== 'origin' || refspec === undefined || extra.length > 0) {
    throw new WriteShapeError('A push is `git push origin <PR branch>` or `git push origin HEAD:<PR branch>`');
  }
  // `<source>:<destination>` pushes whatever the source names, so the source must be the worktree's checked-out HEAD.
  // Any other source (a local branch, a tag, a commit) would push history that was never part of the PR.
  const colon = refspec.indexOf(':');
  if (colon >= 0 && refspec.slice(0, colon) !== 'HEAD') {
    throw new WriteShapeError(`A push refspec starts from HEAD, not ${refspec.slice(0, colon) || 'an empty source'}`);
  }
  const destination = colon >= 0 ? refspec.slice(colon + 1) : refspec;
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
export function commandTarget(argv) {
  // For `gh api` the target is the endpoint itself, never another argument that happens to look like one.
  if (startsWith(argv, ['gh', 'api'])) {
    const endpoint = parseGhApi(argv).positional[0];
    if (endpoint === undefined || !(REVIEW_API_PATH_RE.test(endpoint) || COPILOT_REQUEST_PATH_RE.test(endpoint))) return null;
    const [, repo, number] = endpoint.match(/^repos\/([^/]+\/[^/]+)\/pulls\/(\d+)/);
    return { repo, number: Number(number) };
  }
  // Two repository options would be read one way here and another by the CLI, so a command carries at most one.
  if (argv.filter((a) => a === '--repo' || a === '-R' || a.startsWith('--repo=')).length > 1) {
    throw new WriteShapeError('A command names its repository once: --repo or -R appears more than once');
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
export function createWriteGate({ enabled = [], runner, mergeOthers = false }) {
  const on = new Set(enabled);
  for (const w of on) {
    if (!WRITE_CLASSES.includes(w)) throw new UnknownWriteClassError(`Unknown write class: ${w}`);
  }
  /** The checks every write passes, enabled or not: a bad command is refused for its own reason, in a dry run too. */
  function check(writeClass, invocation, record) {
    if (!WRITE_CLASSES.includes(writeClass)) {
      throw new UnknownWriteClassError(`Unknown write class: ${writeClass}`);
    }
    if ([invocation.command, ...(invocation.args ?? [])].some((a) => /^--admin\b/.test(a))) {
      throw new MergeGuardError('--admin is never allowed');
    }
    assertCommandMatchesClass(writeClass, invocation);
    // A host override could send the write to another service than the one the ledger records.
    const override = (invocation.args ?? []).find((a) => /^--hostname(=|$)/.test(a));
    if (override !== undefined) throw new WriteShapeError('--hostname is not allowed: a write goes to the configured host only');
    if (writeClass === 'push') assertPushTarget(invocation, record);
    // Another author's PR is not merged without the user's opt-in, in a dry run too: the swarm approves it and leaves the merge.
    if (writeClass === 'merge') assertMergeAllowedForAuthor(record ?? {}, mergeOthers);
  }
  return {
    enabled: on,
    check,
    async perform(writeClass, invocation, record) {
      check(writeClass, invocation, record);
      // The merge guard runs in a dry run too, so a merge that would be refused is never reported as merely proposed.
      if (writeClass === 'merge') guardMerge(invocation, record, { mergeOthers });
      if (!on.has(writeClass)) return { executed: false, dryRun: true, invocation };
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
  gate, ledger, kind, sha, invocation, record, now, writeClass = 'comment', activityAt, completedAt, repingDays,
}) {
  // The check, the post, and the record happen under one lock, and the ledger is re-read inside it, so two
  // runs on the same PR cannot both see "not posted yet" and both post.
  return ledger.withLock(async (lock) => {
    await ledger.reload();
    if (!ledger.canPost(kind, sha, activityAt, { now, repingDays })) {
      return { executed: false, skipped: kind === 'review-reminder' ? 'not-due' : 'already-posted' };
    }
    // The write is not repeatable, so the lock is checked once more right before it, not only after.
    await lock?.assertHeld();
    const outcome = await gate.perform(writeClass, invocation, record);
    if (outcome.executed) {
      const postedAt = new Date(completedAt ? completedAt() : now).toISOString();
      ledger.recordComment({ kind, sha, url: String(outcome.result ?? '').trim(), postedAt });
      await lock?.assertHeld(); // not over the new owner's snapshot if the lock was reclaimed during the post
      await ledger.save();
    }
    return outcome;
  });
}
