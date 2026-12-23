#!/usr/bin/env node
// Command line for the PR swarm ledger, so agents call the tested code in ledger.mjs
// instead of re-implementing its rules.
//
// Usage:
//   node ledger-cli.mjs show           --provider github --repo owner/name --number 12
//   node ledger-cli.mjs get-record     --record-file <triage output file> --provider github --repo owner/name --number 12
//                                      (prints that PR's triage record as JSON)
//   node ledger-cli.mjs should-post    ... --kind stale-nudge --sha <commit>
//   node ledger-cli.mjs should-nudge   ... --last-activity <ISO time>
//   node ledger-cli.mjs should-remind  ... --last-activity <ISO time> [--reping-days <n>]
//   node ledger-cli.mjs record-comment ... --kind stale-nudge --sha <commit> [--url <url>] [--at <ISO time>]
//   node ledger-cli.mjs record-run     ... --sha <commit> --route <route>
//   node ledger-cli.mjs record-review  ... --sha <commit>   (a review of that commit is complete)
//   node ledger-cli.mjs round-trip     ...
//   node ledger-cli.mjs guard-merge    --record-file <triage record json> --verdict-file <verifier verdict json>
//                                      -- gh pr merge <n> --repo <r> --squash
//                                      (or --verifier-verdict <pass|fix|block|hold> --verifier-head <commit> --verifier-pr <owner/repo#number> in place of --verdict-file)
//   node ledger-cli.mjs merge-allowed  --record-file <triage record json> [--provider github --repo owner/name --number 12]
//                                      (exit 0: your own PR, or the run started with PR_SWARM_MERGE_OTHERS=1; exit 15: merge left to the user)
//   node ledger-cli.mjs perform        --class <write class> [--record-file <json> --verdict-file <json>]
//                                      [--provider github --repo owner/name --number 12 --kind <kind> --sha <commit>]
//                                      [--activity-at <ISO time>]   (required with --kind stale-nudge or review-reminder)
//                                      [--reping-days <n>]          (review-reminder: idle days before a reminder, default 7)
//                                      -- <gh|glab|git command>
//   node ledger-cli.mjs question-add    --key <stable key> --text <question> [--recommendation <text>] [--link <url>]
//   node ledger-cli.mjs question-answer --number <n> --answer <text>
//   node ledger-cli.mjs question-list
//   node ledger-cli.mjs summary-write   --input <json: {prs: [...], blocked: [...]}>   (prints and saves the run summary)
//
// --record-file is one triage record, or the triage output file (`triage-prs.mjs --out`): then the PR's record is
// picked with --provider, --repo, and --number. A push (`--class push`) needs it too, so the push target can be
// checked against the PR's own branch.
//
// `perform` is the only way the swarm writes. It runs the command only when its write class is listed in
// $PR_SWARM_WRITES (comma separated: comment, update-branch, push, review, approval, merge). With the variable
// unset, every write is a dry run. A comment (--kind and --sha) is posted at most once per kind and commit; a stale
// nudge is posted again only after new activity on the PR (--activity-at). A target repository may carry a host
// prefix only for github.com or the host in $PR_SWARM_GITLAB_HOST.
// A merge is checked by the merge guard first. Another author's PR is merged only when the user started the run with
// PR_SWARM_MERGE_OTHERS=1 in the environment (agents never set it); otherwise a merge of it exits 15, even as a dry run.
//
// The ledger lives under $PR_SWARM_STATE_DIR (default $HOME/.pr-swarm).
//
// Exit codes: 0 yes/done/executed, 10 no (should-post, should-nudge, should-remind: do not post; perform: already
//             posted or no reminder due), 11 merge guard or scope rejected (reason on stderr), 12 dry run (the write
//             class is not enabled, nothing ran), 13 the command ran and failed, 14 should-remind: the three reminders
//             are used up, ask the user, 15 merge of another author's PR without PR_SWARM_MERGE_OTHERS=1 (the merge is
//             left to the user; merge-allowed and perform --class merge), 2 bad usage or bad ledger, 1 unexpected failure.

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  Ledger, LedgerError, MergeGuardError, MergeNeedsOptInError, UnknownWriteClassError, WriteShapeError, assertTargetMatches,
  assertCopilotRequestAllowed, assertMergeAllowedForAuthor, assertReviewPayloadDoesNotApprove, ghApiInputFile, assertPushRemote, commandTarget, createWriteGate, guardMerge, isResolveThreadInvocation,
  isCopilotRequestInvocation, mergeOthersEnabled, postComment, pushDirectory, resolveThreadId, stateDir, validateVerdict,
} from './ledger.mjs';
import { ScopeError, loadScope } from './scope.mjs';
import { LockLostError, LockTimeoutError } from './file-lock.mjs';
import { OpenQuestions, QuestionError, writeSummary } from './open-questions.mjs';
import { CliCommandError, classify, loadGithub } from './triage-prs.mjs';

export class CliUsageError extends Error {}
export class WriteCommandError extends Error {}

export const EXIT = {
  OK: 0, NO: 10, REJECTED: 11, DRY_RUN: 12, COMMAND_FAILED: 13, ESCALATE: 14, MERGE_OPT_IN: 15, USAGE: 2, FATAL: 1,
};

const COMMANDS = [
  'show', 'get-record', 'should-post', 'should-nudge', 'should-remind', 'record-comment', 'record-run', 'record-review', 'round-trip',
  'guard-merge', 'merge-allowed', 'perform', 'question-add', 'question-answer', 'question-list', 'summary-write',
];
const ALLOWED_EXECUTABLES = new Set(['gh', 'glab', 'git']);
// The write classes whose writes are recorded in the ledger and so need --kind and --sha.
const KEYED_CLASSES = new Set(['comment', 'review', 'approval']);
const execFileAsync = promisify(execFile);

/**
 * Re-check a PR on fresh data right before a merge. The triage record can be old: approval, checks, and the
 * merge state may have changed while the head stayed the same. GitLab records are returned unchanged, because the
 * merge guard rejects every GitLab merge request.
 */
async function refreshRecord(record, now) {
  if (record.provider !== 'github') return record;
  const fresh = await loadGithub(record.repo, record.number);
  return classify(fresh, { me: '', meGitlab: '', staleDays: 14, now });
}

/** Run a command for real. Only reached when the write class is enabled. */
async function execRunner(invocation) {
  try {
    const { stdout } = await execFileAsync(invocation.command, invocation.args, { maxBuffer: 16 * 1024 * 1024 });
    return stdout;
  } catch (err) {
    throw new WriteCommandError(`${invocation.command} ${invocation.args.join(' ')} failed: ${err.stderr || err.message}`);
  }
}

/** Split argv into a command, `--key value` options, and the tokens after a bare `--`. */
export function parseArgv(argv) {
  const [command, ...rest] = argv;
  if (!COMMANDS.includes(command)) {
    throw new CliUsageError(`Unknown or missing command. Use one of: ${COMMANDS.join(', ')}`);
  }
  const options = {};
  let tail = [];
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token === '--') {
      tail = rest.slice(i + 1);
      break;
    }
    if (!token.startsWith('--')) throw new CliUsageError(`Unexpected argument: ${token}`);
    const value = rest[++i];
    if (value === undefined || value.startsWith('--')) throw new CliUsageError(`${token} needs a value`);
    options[token.slice(2)] = value;
  }
  return { command, options, tail };
}

function need(options, ...names) {
  for (const name of names) {
    if (options[name] === undefined) throw new CliUsageError(`--${name} is required`);
  }
}

function prLocator(options) {
  need(options, 'provider', 'repo', 'number');
  const number = Number(options.number);
  if (!Number.isInteger(number)) throw new CliUsageError('--number must be an integer');
  return { provider: options.provider, repo: options.repo, number };
}

async function readJsonFile(file, what) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT' || err instanceof SyntaxError) throw new CliUsageError(`Cannot read ${what} from ${file}`);
    throw err;
  }
}

/**
 * One PR's triage record. The file is either a single record, or the triage output file (a wrapper with a
 * `records` list), from which the record of the PR named by --provider, --repo, and --number is picked.
 */
function selectRecord(parsed, options) {
  if (!Array.isArray(parsed.records)) {
    // A single record is for one PR, so a locator that names another PR is an error: the ledger would be for one PR
    // and the write (a push to the record's branch, say) for another.
    const given = { provider: options.provider, repo: options.repo, number: options.number };
    const mismatch = Object.entries(given).find(([key, value]) => value !== undefined
      && String(parsed[key]).toLowerCase() !== String(value).toLowerCase());
    if (mismatch) {
      throw new CliUsageError(`The record is for ${parsed.repo}#${parsed.number}, not the ${mismatch[0]} ${mismatch[1]} named by the locator`);
    }
    return parsed;
  }
  const locator = prLocator(options);
  const found = parsed.records.find((r) => r.provider === locator.provider && r.repo === locator.repo && r.number === locator.number);
  if (!found) throw new CliUsageError(`The triage file has no record for ${locator.repo}#${locator.number}`);
  return found;
}

/** The verifier's verdict and the commit it covers, from a verdict file or from the two flags. */
async function readVerdict(options) {
  const flags = ['verifier-verdict', 'verifier-head', 'verifier-pr'].some((name) => options[name] !== undefined);
  if (options['verdict-file'] !== undefined) {
    if (flags) throw new CliUsageError('Give --verdict-file, or --verifier-verdict with --verifier-head and --verifier-pr, not both');
    const { verdict, headSha, pr } = validateVerdict(await readJsonFile(options['verdict-file'], 'a verifier verdict'));
    return { verifierVerdict: verdict, verifierHead: headSha, verifierPr: pr };
  }
  return {
    ...(options['verifier-verdict'] === undefined ? {} : { verifierVerdict: options['verifier-verdict'] }),
    ...(options['verifier-head'] === undefined ? {} : { verifierHead: options['verifier-head'] }),
    ...(options['verifier-pr'] === undefined ? {} : { verifierPr: options['verifier-pr'] }),
  };
}

/** Read the triage record for a PR and attach the verifier's verdict for its current head. */
async function readRecord(options) {
  need(options, 'record-file');
  const record = selectRecord(await readJsonFile(options['record-file'], 'a triage record'), options);
  return { ...record, ...(await readVerdict(options)) };
}

/** Change and save the ledger under the per-PR lock, re-reading it first so no other run's change is lost. */
async function mutate(ledger, change) {
  await ledger.withLock(async (lock) => {
    await ledger.reload();
    change();
    await lock?.assertHeld(); // a run that lost the lock must not write its snapshot over the new owner's
    await ledger.save();
  });
}

function enabledWrites(env) {
  return (env.PR_SWARM_WRITES ?? '').split(',').map((w) => w.trim()).filter(Boolean);
}

function describeOutcome(outcome, writeClass, invocation) {
  if (outcome.skipped === 'already-posted') {
    return { code: EXIT.NO, out: 'skip: already posted for this commit' };
  }
  if (outcome.skipped === 'not-due') {
    return { code: EXIT.NO, out: 'skip: no reminder is due' };
  }
  if (outcome.dryRun) {
    const shown = [invocation.command, ...invocation.args].join(' ');
    return { code: EXIT.DRY_RUN, out: `dry run: ${writeClass} is not enabled (set PR_SWARM_WRITES); would run: ${shown}` };
  }
  return { code: EXIT.OK, out: String(outcome.result ?? '').trim() };
}

/** The reminder period in days from `--reping-days`, or undefined for the default. */
function parseRepingDays(options) {
  if (options['reping-days'] === undefined) return undefined;
  const days = Number(options['reping-days']);
  if (!(Number.isFinite(days) && days > 0)) throw new CliUsageError('--reping-days must be a positive number');
  return days;
}

const THREAD_OWNER_QUERY = 'query($id: ID!) { node(id: $id) { ... on PullRequestReviewThread { pullRequest { number repository { nameWithOwner } } } } }';

/** The pull request a review thread belongs to, read from GitHub. */
async function ownerOfThread(threadId) {
  try {
    const { stdout } = await execFileAsync('gh', ['api', 'graphql', '-f', `query=${THREAD_OWNER_QUERY}`, '-f', `id=${threadId}`],
      { maxBuffer: 1024 * 1024 });
    const pr = JSON.parse(stdout).data?.node?.pullRequest;
    return pr ? { repo: pr.repository.nameWithOwner, number: pr.number } : null;
  } catch (err) {
    throw new WriteCommandError(`Could not read which pull request thread ${threadId} belongs to: ${err.stderr || err.message}`);
  }
}

/** The URL of `origin` in a worktree (the current directory when none is given). A local read: no network. */
async function originUrlOf(directory) {
  try {
    const { stdout } = await execFileAsync('git', [...(directory ? ['-C', directory] : []), 'remote', 'get-url', 'origin']);
    return stdout.trim();
  } catch (err) {
    throw new WriteCommandError(`Could not read origin in ${directory ?? 'the current directory'}: ${err.stderr || err.message}`);
  }
}

/** Throw unless the thread the command resolves belongs to the PR the locator names. */
async function assertThreadBelongsToPr(invocation, locator, threadOwner) {
  const threadId = resolveThreadId(invocation);
  const owner = await threadOwner(threadId);
  if (!owner || owner.repo.toLowerCase() !== locator.repo.toLowerCase() || owner.number !== locator.number) {
    const found = owner ? `${owner.repo}#${owner.number}` : 'no pull request';
    throw new WriteShapeError(`Thread ${threadId} belongs to ${found}, not ${locator.repo}#${locator.number}`);
  }
}

/**
 * Every repository a write names: the one the command acts on, the locator's, and the triage record's. The swarm
 * writes only to PDS EN product repositories, so each of them must be one, and a write that names none is refused,
 * because a command with no `--repo` acts on whatever repository the current directory belongs to.
 */
async function repositoriesOfWrite(options, invocation) {
  const repos = [];
  const target = commandTarget([invocation.command, ...invocation.args]);
  if (target) repos.push(target.repo);
  if (options.repo !== undefined) repos.push(options.repo);
  if (options['record-file'] !== undefined) {
    repos.push(selectRecord(await readJsonFile(options['record-file'], 'a triage record'), options).repo);
  }
  return repos.filter(Boolean);
}

const UNSCOPED_MESSAGE = 'Cannot tell which repository this write is for; pass the PR locator (--provider, --repo, --number) or the triage record (--record-file), so it can be checked against the PDS EN products';

/**
 * The write gate for a write whose repository was named: every one of them is checked against the PDS EN products
 * before anything else, so a write to another node's repository or a fork is refused up front. A write that names
 * none still gets the gate's own shape checks first (a forceful push is refused as a forceful push), and is then
 * refused because its target cannot be scoped.
 */
export async function scopedGate(baseGate, options, invocation, scope) {
  const repos = await repositoriesOfWrite(options, invocation);
  for (const repo of repos) scope.assertWritable(repo);
  if (repos.length > 0) return baseGate;
  return {
    ...baseGate,
    async perform(writeClass, inv, record) {
      baseGate.check(writeClass, inv, record);
      throw new ScopeError(UNSCOPED_MESSAGE);
    },
  };
}

/** Run one write through the gate: dry run unless its class is enabled, deduplicated when it is a comment. */
async function performWrite(options, tail, {
  env, now, runner, refresh, threadOwner, remoteUrl, scopeLoader,
}) {
  need(options, 'class');
  if (tail.length === 0) throw new CliUsageError('Give the command to run after `--`');
  if (!ALLOWED_EXECUTABLES.has(tail[0])) {
    throw new CliUsageError(`Only ${[...ALLOWED_EXECUTABLES].join(', ')} may be run, not ${tail[0]}`);
  }
  const writeClass = options.class;
  const invocation = { command: tail[0], args: tail.slice(1) };
  // A review posted through the API with a payload file may not carry the APPROVE event: approving is the approval class.
  const payloadFile = writeClass === 'review' && invocation.command === 'gh' && invocation.args[0] === 'api' ? ghApiInputFile(invocation) : null;
  if (payloadFile) assertReviewPayloadDoesNotApprove(await readJsonFile(payloadFile, 'the review payload'));
  const gitlabHost = env.PR_SWARM_GITLAB_HOST; // the only host prefix a target repository may carry, besides github.com
  const enabled = enabledWrites(env);
  // Checked in a dry run too, so a write to a repository the swarm does not serve is refused with its reason up front.
  const gate = await scopedGate(
    createWriteGate({ enabled, runner, mergeOthers: mergeOthersEnabled(env) }), options, invocation, await scopeLoader(env),
  );
  let record = {};
  if (writeClass === 'merge') {
    const given = await readRecord(options);
    // Another author's PR is refused before anything is fetched: nothing to re-check when the merge is left to the user.
    assertMergeAllowedForAuthor(given, mergeOthersEnabled(env));
    // Only a real merge needs fresh data; a dry run reads nothing from the network.
    const fresh = enabled.includes('merge') ? await refresh(given, now()) : given;
    // The refresh classifies without knowing the user, so whose PR it is comes from the triage record.
    record = {
      ...fresh, mine: given.mine, verifierVerdict: given.verifierVerdict, verifierHead: given.verifierHead, verifierPr: given.verifierPr,
    };
  }
  // A push is checked against the PR's own branch, so it needs the PR's record. Without one the gate rejects the
  // push (after the shape checks), so a forceful or mistargeted push is refused with the reason it was refused for.
  if (writeClass === 'push' && options['record-file'] !== undefined) {
    record = await readRecord(options);
    // The branch name is the PR's only in the PR's repository, so the worktree's origin must be that repository.
    // This reads the local git config, not the network, so a dry run checks it too.
    if (invocation.command === 'git' && /^(-C|push)$/.test(invocation.args[0] ?? '')) {
      assertPushRemote(await remoteUrl(pushDirectory(invocation)), record, gitlabHost);
    }
  }

  // Asking Copilot to review is recorded under its own kind, once per head, and only for a fork PR that Copilot has not
  // reviewed at its current head or been asked to review.
  const asksCopilot = isCopilotRequestInvocation(invocation);
  if (asksCopilot !== (options.kind === 'copilot-request')) {
    throw new WriteShapeError('A request for a Copilot review is recorded with --kind copilot-request, and that kind is for nothing else');
  }
  if (asksCopilot) {
    record = await readRecord(options);
    assertCopilotRequestAllowed(record);
  }

  if (options.kind === undefined) {
    const resolvingThread = isResolveThreadInvocation(invocation);
    // A comment, a review, and an approval are each recorded in the ledger, so a rerun cannot post them twice.
    // Resolving a thread that is already resolved changes nothing, so that one call needs no key.
    if (KEYED_CLASSES.has(writeClass) && !resolvingThread) {
      throw new CliUsageError(`The ${writeClass} class needs --kind and --sha with the PR locator, so the write is recorded in the ledger and a rerun does not repeat it`);
    }
    // These two have no other proof of which PR they act on, so the locator is required: a branch update must
    // target the PR being processed, and a thread must belong to it.
    const locatorRequired = writeClass === 'update-branch' || resolvingThread;
    if (resolvingThread) {
      const locator = prLocator(options);
      if (locator.provider !== 'github') throw new CliUsageError('Resolving a review thread is a GitHub write: use --provider github');
      // The lookup reads from the network, so a dry run (which reads nothing) skips it.
      if (enabled.includes(writeClass)) await assertThreadBelongsToPr(invocation, locator, threadOwner);
    } else if (invocation.command !== 'git' && (locatorRequired || options.repo !== undefined || options.number !== undefined)) {
      // The command must act on the PR the locator names. A `git` command names no PR; there the locator only
      // picks the record.
      assertTargetMatches(invocation, prLocator(options), { gitlabHost });
    }
    return describeOutcome(await gate.perform(writeClass, invocation, record), writeClass, invocation);
  }
  need(options, 'sha');
  // A stale nudge repeats only after new activity on the PR, so it is keyed on that activity time, not the commit.
  // A review reminder is keyed on that time too: it is due only when nobody acted since the swarm's last comment.
  if (options.kind === 'stale-nudge' || options.kind === 'review-reminder') need(options, 'activity-at');
  const repingDays = parseRepingDays(options);
  const locator = prLocator(options);
  assertTargetMatches(invocation, locator, { gitlabHost });
  const ledger = await Ledger.load({ dir: stateDir(env), ...locator });
  const outcome = await postComment({
    gate, ledger, writeClass, kind: options.kind, sha: options.sha, invocation, record, now: now(),
    activityAt: options['activity-at'], completedAt: now, repingDays,
  });
  return describeOutcome(outcome, writeClass, invocation);
}

/** The open questions for the user, and the run summary that lists them. These write only local state files. */
async function runQuestionCommand(command, options, { env, now }) {
  const dir = stateDir(env);
  // Adding and answering change the shared file, so they run under its lock and read it again inside the lock.
  switch (command) {
    case 'question-add': {
      need(options, 'key', 'text');
      const { question, created } = await OpenQuestions.mutate(dir, (questions) => questions.add({
        key: options.key, text: options.text, recommendation: options.recommendation ?? '',
        links: options.link === undefined ? [] : [options.link],
      }, now()));
      let state = 'asked';
      if (!created) state = question.status === 'open' ? 'already open' : 'already answered';
      return { code: EXIT.OK, out: `${state}: ${question.number}` };
    }
    case 'question-answer': {
      need(options, 'number', 'answer');
      await OpenQuestions.mutate(dir, (questions) => questions.answer(Number(options.number), options.answer, now()));
      return { code: EXIT.OK, out: `answered: ${options.number}` };
    }
    case 'question-list':
      return { code: EXIT.OK, out: JSON.stringify((await OpenQuestions.load(dir)).open(), null, 2) };
    default: {
      need(options, 'input');
      const input = await readJsonFile(options.input, 'the run summary input');
      const questions = (await OpenQuestions.load(dir)).open();
      const { file, text } = await writeSummary(dir, { prs: input.prs, blocked: input.blocked, questions }, now());
      return { code: EXIT.OK, out: `${text}\nsaved: ${file}` };
    }
  }
}

/**
 * Run one command. Returns the exit code and the text for stdout; throws the ledger's own
 * errors, which the entry point turns into exit codes.
 * @param {string[]} argv
 * @param {{env?: object, now?: () => number}} [context]
 */
export async function run(argv, {
  env = process.env, now = () => Date.now(), runner = execRunner, refresh = refreshRecord, threadOwner = ownerOfThread,
  remoteUrl = originUrlOf, scopeLoader = (e) => loadScope(e),
} = {}) {
  const { command, options, tail } = parseArgv(argv);

  if (command === 'guard-merge') {
    if (tail.length === 0) throw new CliUsageError('Give the merge command after `--`');
    const record = await readRecord(options);
    (await scopeLoader(env)).assertWritable(record.repo);
    guardMerge({ command: tail[0], args: tail.slice(1) }, record, { mergeOthers: mergeOthersEnabled(env) });
    return { code: EXIT.OK, out: 'merge allowed on this record (not re-checked on fresh data; perform --class merge does that before it merges)' };
  }

  if (command === 'merge-allowed') {
    // Whether the swarm may merge this PR at all, before the verdict and the merge gate: it is the user's own PR, or
    // the user started the run with PR_SWARM_MERGE_OTHERS=1. Agents ask this first, so they never attempt a merge that is left to the user.
    const record = await readRecord(options);
    assertMergeAllowedForAuthor(record, mergeOthersEnabled(env));
    return { code: EXIT.OK, out: record.mine === true ? 'merge allowed: your own PR' : 'merge allowed: PR_SWARM_MERGE_OTHERS=1' };
  }

  if (command === 'get-record') {
    need(options, 'record-file');
    const record = selectRecord(await readJsonFile(options['record-file'], 'a triage record'), options);
    return { code: EXIT.OK, out: JSON.stringify(record, null, 2) };
  }

  if (command === 'perform') {
    return performWrite(options, tail, { env, now, runner, refresh, threadOwner, remoteUrl, scopeLoader });
  }

  if (['question-add', 'question-answer', 'question-list', 'summary-write'].includes(command)) {
    return runQuestionCommand(command, options, { env, now });
  }

  const ledger = await Ledger.load({ dir: stateDir(env), ...prLocator(options) });

  switch (command) {
    case 'show':
      return { code: EXIT.OK, out: JSON.stringify(ledger.data, null, 2) };
    case 'should-post': {
      need(options, 'kind', 'sha');
      return ledger.shouldPost(options.kind, options.sha)
        ? { code: EXIT.OK, out: 'post' }
        : { code: EXIT.NO, out: 'skip: already posted for this commit' };
    }
    case 'should-nudge': {
      need(options, 'last-activity');
      if (Number.isNaN(Date.parse(options['last-activity']))) {
        throw new CliUsageError('--last-activity must be an ISO time');
      }
      return ledger.shouldNudge(options['last-activity'])
        ? { code: EXIT.OK, out: 'nudge' }
        : { code: EXIT.NO, out: 'skip: nudged since the last activity' };
    }
    case 'should-remind': {
      need(options, 'last-activity');
      if (Number.isNaN(Date.parse(options['last-activity']))) {
        throw new CliUsageError('--last-activity must be an ISO time');
      }
      const state = ledger.reminderState({ lastActivityAt: options['last-activity'], now: now(), repingDays: parseRepingDays(options) });
      const detail = state.since === null ? '' : ` (${state.reminders} of 3 reminders sent; no activity for ${state.idleDays} days since ${state.since})`;
      if (state.action === 'remind') return { code: EXIT.OK, out: `remind${detail}` };
      if (state.action === 'escalate') return { code: EXIT.ESCALATE, out: `escalate${detail}` };
      return { code: EXIT.NO, out: `${state.action}${detail}` };
    }
    case 'record-comment': {
      need(options, 'kind', 'sha');
      const at = options.at ?? new Date(now()).toISOString();
      await mutate(ledger, () => ledger.recordComment({ kind: options.kind, sha: options.sha, url: options.url, postedAt: at }));
      return { code: EXIT.OK, out: `recorded ${options.kind} for ${options.sha}` };
    }
    case 'record-run': {
      need(options, 'sha', 'route');
      await mutate(ledger, () => ledger.recordRun({ sha: options.sha, route: options.route, now: now() }));
      return { code: EXIT.OK, out: `recorded run at ${options.sha}` };
    }
    case 'record-review': {
      need(options, 'sha');
      await mutate(ledger, () => ledger.recordReview(options.sha));
      return { code: EXIT.OK, out: `recorded review at ${options.sha}` };
    }
    case 'round-trip': {
      await mutate(ledger, () => ledger.completeRoundTrip());
      return { code: EXIT.OK, out: String(ledger.roundTrips) };
    }
    default:
      throw new CliUsageError(`Unhandled command: ${command}`);
  }
}

async function main() {
  try {
    const { code, out } = await run(process.argv.slice(2));
    if (out) console.log(out);
    process.exit(code);
  } catch (err) {
    if (err instanceof ScopeError) {
      console.error(`write refused: ${err.message}`);
      process.exit(EXIT.REJECTED);
    }
    if (err instanceof MergeNeedsOptInError) {
      console.error(`merge left to the user: ${err.message}`);
      process.exit(EXIT.MERGE_OPT_IN);
    }
    if (err instanceof MergeGuardError || err instanceof WriteShapeError) {
      console.error(`merge rejected: ${err.message}`);
      process.exit(EXIT.REJECTED);
    }
    if (err instanceof WriteCommandError || err instanceof CliCommandError) {
      console.error(err.message);
      process.exit(EXIT.COMMAND_FAILED);
    }
    if (err instanceof CliUsageError || err instanceof LedgerError || err instanceof UnknownWriteClassError
      || err instanceof QuestionError || err instanceof LockTimeoutError || err instanceof LockLostError) {
      console.error(err.message);
      process.exit(EXIT.USAGE);
    }
    console.error('Fatal error:', err);
    process.exit(EXIT.FATAL);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
