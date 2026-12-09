#!/usr/bin/env node
// Command line for the PR swarm ledger, so agents call the tested code in ledger.mjs
// instead of re-implementing its rules.
//
// Usage:
//   node ledger-cli.mjs show           --provider github --repo owner/name --number 12
//   node ledger-cli.mjs should-post    ... --kind stale-nudge --sha <commit>
//   node ledger-cli.mjs should-nudge   ... --last-activity <ISO time>
//   node ledger-cli.mjs record-comment ... --kind stale-nudge --sha <commit> [--url <url>] [--at <ISO time>]
//   node ledger-cli.mjs record-run     ... --sha <commit> --route <route>
//   node ledger-cli.mjs record-review  ... --sha <commit>   (a review of that commit is complete)
//   node ledger-cli.mjs round-trip     ...
//   node ledger-cli.mjs guard-merge    --record-file <triage record json> --verifier-verdict <pass|fix|block>
//                                      --verifier-head <commit the verdict covers> -- gh pr merge <n> --repo <r> --squash
//   node ledger-cli.mjs perform        --class <write class> [--record-file <json> --verifier-verdict <v> --verifier-head <sha>]
//                                      [--provider github --repo owner/name --number 12 --kind <kind> --sha <commit>]
//                                      [--activity-at <ISO time>]   (required with --kind stale-nudge)
//                                      -- <gh|glab|git command>
//
// `perform` is the only way the swarm writes. It runs the command only when its write class is listed in
// $PR_SWARM_WRITES (comma separated: comment, update-branch, push, review, approval, merge). With the variable
// unset, every write is a dry run. A comment (--kind and --sha) is posted at most once per kind and commit; a stale
// nudge is posted again only after new activity on the PR (--activity-at). A target repository may carry a host
// prefix only for github.com or the host in $PR_SWARM_GITLAB_HOST.
// A merge is checked by the merge guard first.
//
// The ledger lives under $PR_SWARM_STATE_DIR (default $HOME/.pr-swarm).
//
// Exit codes: 0 yes/done/executed, 10 no (should-post and should-nudge: do not post; perform: already posted),
//             11 merge guard rejected (reason on stderr), 12 dry run (the write class is not enabled, nothing ran),
//             13 the command ran and failed, 2 bad usage or bad ledger, 1 unexpected failure.

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  Ledger, LedgerError, MergeGuardError, UnknownWriteClassError, WriteShapeError, assertTargetMatches,
  createWriteGate, guardMerge, postComment, stateDir,
} from './ledger.mjs';
import { CliCommandError, classify, loadGithub } from './triage-prs.mjs';

export class CliUsageError extends Error {}
export class WriteCommandError extends Error {}

export const EXIT = { OK: 0, NO: 10, REJECTED: 11, DRY_RUN: 12, COMMAND_FAILED: 13, USAGE: 2, FATAL: 1 };

const COMMANDS = [
  'show', 'should-post', 'should-nudge', 'record-comment', 'record-run', 'record-review', 'round-trip',
  'guard-merge', 'perform',
];
const ALLOWED_EXECUTABLES = new Set(['gh', 'glab', 'git']);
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

/** Read the triage record for a PR and attach the verifier's verdict for its current head. */
async function readRecord(options) {
  need(options, 'record-file');
  let record;
  try {
    record = JSON.parse(await readFile(options['record-file'], 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT' || err instanceof SyntaxError) {
      throw new CliUsageError(`Cannot read a triage record from ${options['record-file']}`);
    }
    throw err;
  }
  return {
    ...record,
    ...(options['verifier-verdict'] === undefined ? {} : { verifierVerdict: options['verifier-verdict'] }),
    ...(options['verifier-head'] === undefined ? {} : { verifierHead: options['verifier-head'] }),
  };
}

/** Change and save the ledger under the per-PR lock, re-reading it first so no other run's change is lost. */
async function mutate(ledger, change) {
  await ledger.withLock(async () => {
    await ledger.reload();
    change();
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
  if (outcome.dryRun) {
    const shown = [invocation.command, ...invocation.args].join(' ');
    return { code: EXIT.DRY_RUN, out: `dry run: ${writeClass} is not enabled (set PR_SWARM_WRITES); would run: ${shown}` };
  }
  return { code: EXIT.OK, out: String(outcome.result ?? '').trim() };
}

/** Run one write through the gate: dry run unless its class is enabled, deduplicated when it is a comment. */
async function performWrite(options, tail, { env, now, runner, refresh }) {
  need(options, 'class');
  if (tail.length === 0) throw new CliUsageError('Give the command to run after `--`');
  if (!ALLOWED_EXECUTABLES.has(tail[0])) {
    throw new CliUsageError(`Only ${[...ALLOWED_EXECUTABLES].join(', ')} may be run, not ${tail[0]}`);
  }
  const writeClass = options.class;
  const invocation = { command: tail[0], args: tail.slice(1) };
  const gitlabHost = env.PR_SWARM_GITLAB_HOST; // the only host prefix a target repository may carry, besides github.com
  const enabled = enabledWrites(env);
  const gate = createWriteGate({ enabled, runner });
  let record = {};
  if (writeClass === 'merge') {
    const given = await readRecord(options);
    // Only a real merge needs fresh data; a dry run reads nothing from the network.
    const fresh = enabled.includes('merge') ? await refresh(given, now()) : given;
    record = { ...fresh, verifierVerdict: given.verifierVerdict, verifierHead: given.verifierHead };
  }

  if (options.kind === undefined) {
    if (writeClass === 'comment') {
      throw new CliUsageError('A comment needs --kind and --sha so it is recorded in the ledger');
    }
    // A locator is optional here, but when it is given the command must act on the PR it names.
    if (options.repo !== undefined || options.number !== undefined) assertTargetMatches(invocation, prLocator(options), { gitlabHost });
    return describeOutcome(await gate.perform(writeClass, invocation, record), writeClass, invocation);
  }
  need(options, 'sha');
  // A stale nudge repeats only after new activity on the PR, so it is keyed on that activity time, not the commit.
  if (options.kind === 'stale-nudge') need(options, 'activity-at');
  const locator = prLocator(options);
  assertTargetMatches(invocation, locator, { gitlabHost });
  const ledger = await Ledger.load({ dir: stateDir(env), ...locator });
  const outcome = await postComment({
    gate, ledger, writeClass, kind: options.kind, sha: options.sha, invocation, record, now: now(),
    activityAt: options['activity-at'], completedAt: now,
  });
  return describeOutcome(outcome, writeClass, invocation);
}

/**
 * Run one command. Returns the exit code and the text for stdout; throws the ledger's own
 * errors, which the entry point turns into exit codes.
 * @param {string[]} argv
 * @param {{env?: object, now?: () => number}} [context]
 */
export async function run(argv, {
  env = process.env, now = () => Date.now(), runner = execRunner, refresh = refreshRecord,
} = {}) {
  const { command, options, tail } = parseArgv(argv);

  if (command === 'guard-merge') {
    if (tail.length === 0) throw new CliUsageError('Give the merge command after `--`');
    guardMerge({ command: tail[0], args: tail.slice(1) }, await readRecord(options));
    return { code: EXIT.OK, out: 'merge allowed' };
  }

  if (command === 'perform') return performWrite(options, tail, { env, now, runner, refresh });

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
    if (err instanceof MergeGuardError || err instanceof WriteShapeError) {
      console.error(`merge rejected: ${err.message}`);
      process.exit(EXIT.REJECTED);
    }
    if (err instanceof WriteCommandError || err instanceof CliCommandError) {
      console.error(err.message);
      process.exit(EXIT.COMMAND_FAILED);
    }
    if (err instanceof CliUsageError || err instanceof LedgerError || err instanceof UnknownWriteClassError) {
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
