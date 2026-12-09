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
//   node ledger-cli.mjs round-trip     ...
//   node ledger-cli.mjs guard-merge    --record-file <triage record json> -- gh pr merge <n> --repo <r> --squash
//
// The ledger lives under $PR_SWARM_STATE_DIR (default $HOME/.pr-swarm).
//
// Exit codes: 0 yes/done, 10 no (should-post and should-nudge: do not post),
//             11 merge guard rejected (reason on stderr), 2 bad usage or bad ledger, 1 unexpected failure.

import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { Ledger, LedgerError, MergeGuardError, guardMerge, stateDir } from './ledger.mjs';

export class CliUsageError extends Error {}

export const EXIT = { OK: 0, NO: 10, REJECTED: 11, USAGE: 2, FATAL: 1 };

const COMMANDS = ['show', 'should-post', 'should-nudge', 'record-comment', 'record-run', 'round-trip', 'guard-merge'];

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

/**
 * Run one command. Returns the exit code and the text for stdout; throws the ledger's own
 * errors, which the entry point turns into exit codes.
 * @param {string[]} argv
 * @param {{env?: object, now?: () => number}} [context]
 */
export async function run(argv, { env = process.env, now = () => Date.now() } = {}) {
  const { command, options, tail } = parseArgv(argv);

  if (command === 'guard-merge') {
    need(options, 'record-file');
    if (tail.length === 0) throw new CliUsageError('Give the merge command after `--`');
    let record;
    try {
      record = JSON.parse(await readFile(options['record-file'], 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT' || err instanceof SyntaxError) {
        throw new CliUsageError(`Cannot read a triage record from ${options['record-file']}`);
      }
      throw err;
    }
    guardMerge({ command: tail[0], args: tail.slice(1) }, record);
    return { code: EXIT.OK, out: 'merge allowed' };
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
    case 'record-comment': {
      need(options, 'kind', 'sha');
      const at = options.at ?? new Date(now()).toISOString();
      ledger.recordComment({ kind: options.kind, sha: options.sha, url: options.url, postedAt: at });
      await ledger.save();
      return { code: EXIT.OK, out: `recorded ${options.kind} for ${options.sha}` };
    }
    case 'record-run': {
      need(options, 'sha', 'route');
      ledger.recordRun({ sha: options.sha, route: options.route, now: now() });
      await ledger.save();
      return { code: EXIT.OK, out: `recorded run at ${options.sha}` };
    }
    case 'round-trip': {
      ledger.completeRoundTrip();
      await ledger.save();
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
    if (err instanceof MergeGuardError) {
      console.error(`merge rejected: ${err.message}`);
      process.exit(EXIT.REJECTED);
    }
    if (err instanceof CliUsageError || err instanceof LedgerError) {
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
