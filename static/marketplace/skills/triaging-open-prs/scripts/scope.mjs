// Which repositories the swarm may touch: the repositories of PDS EN products, read from
// NASA-PDS/.github conf/pds-products.yaml (the file the other PDS skills use).
//
// - A repository in an `ignore: true` product (another node's tools, external dependencies) or in the
//   `forked_repositories` list is not a PDS EN repository: the swarm skips it and never writes there.
// - A repository in no product is an unknown product: no writes either, until the file says what it is.
// - When the file cannot be loaded, every write is refused. The swarm never falls back to "allow everything".

import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import {
  PRODUCTS_CONFIG_URL, ProductsConfigError, parseProductsConfig,
} from '../../shared-resources/products-config.mjs';

/** A write was refused because of the repository it targets, or the products file could not be loaded. */
export class ScopeError extends Error {}

export const SCOPE = Object.freeze({
  IN: 'in-scope', IGNORED: 'ignored', FORKED: 'forked', UNKNOWN: 'unknown',
});

export const PRODUCTS_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // the same 7-day refresh the other skills use
const CACHE_FILE = 'pds-products.yaml';

/** The repository name without its owner or group, lower case: `NASA-PDS/Registry-Loader` is `registry-loader`. */
export function repoName(repo) {
  return String(repo).trim().replace(/\.git$/i, '').split('/').filter(Boolean).pop()?.toLowerCase() ?? '';
}

/**
 * The owner (GitHub organization or GitLab group) of an `owner/name` path, lower case. A scheme and a host prefix are
 * dropped first. A bare name has no owner.
 */
export function ownerOf(repo, hosts = DEFAULT_HOSTS) {
  const parts = String(repo).trim().toLowerCase().replace(/^https?:\/\//, '').split('/').filter(Boolean);
  // A first segment that looks like a host is dropped only when it is a host the swarm serves; any other host has no owner.
  if (parts.length > 1 && parts[0].includes('.')) {
    if (!hosts.has(parts[0])) return '';
    parts.shift();
  }
  return parts.length > 1 ? parts[0] : '';
}

const DEFAULT_HOSTS = new Set(['github.com']);

/** The hosts a repository path may carry as a prefix: github.com and the configured GitLab host. */
export function hostsFrom(env = process.env) {
  const gitlab = env.PR_SWARM_GITLAB_HOST?.trim().toLowerCase();
  return new Set(gitlab ? ['github.com', gitlab] : ['github.com']);
}

/** The owners whose repositories the swarm serves: `PR_SWARM_OWNERS` (comma separated), else `nasa-pds`. */
export function ownersFrom(env = process.env) {
  const list = (env.PR_SWARM_OWNERS ?? 'nasa-pds').split(',').map((o) => o.trim().toLowerCase()).filter(Boolean);
  return new Set(list.length > 0 ? list : ['nasa-pds']);
}

/**
 * Where a repository stands: forks and ignored products first, then products the swarm serves.
 * @param {string} repo `owner/name` (a GitLab `group/project` path works the same)
 * @param {{ignored: Set<string>, mapped: Set<string>, forked: Set<string>}} config the parsed products file
 * @param {Set<string>} [owners] the owners that count; a repository of any other owner is not a PDS EN product, whatever its name
 * @returns {{status: string, reason: string}}
 */
export function scopeOf(repo, config, owners, hosts) {
  const name = repoName(repo);
  if (owners && !owners.has(ownerOf(repo, hosts))) {
    return { status: SCOPE.UNKNOWN, reason: `unknown product: the owner ${ownerOf(repo, hosts) || '(none)'} is not one of the PDS EN owners (${[...owners].join(', ')})` };
  }
  if (config.forked.has(name)) {
    return { status: SCOPE.FORKED, reason: 'not a PDS EN product (a forked repository)' };
  }
  if (config.ignored.has(name)) {
    return { status: SCOPE.IGNORED, reason: 'not a PDS EN product (it is in a product marked ignore: another node, or an external dependency)' };
  }
  if (config.mapped.has(name)) return { status: SCOPE.IN, reason: 'a PDS EN product repository' };
  return { status: SCOPE.UNKNOWN, reason: 'unknown product: the repository is in no PDS EN product' };
}

/** The state directory, spelled the same way as the ledger's. */
function stateDirOf(env) {
  return env.PR_SWARM_STATE_DIR ?? path.join(env.HOME ?? homedir(), '.pr-swarm');
}

async function fetchProductsText(url) {
  let response;
  try {
    response = await fetch(url);
  } catch (err) {
    throw new ScopeError(`Cannot fetch ${url}: ${err.message}`);
  }
  if (!response.ok) throw new ScopeError(`Cannot fetch ${url}: HTTP ${response.status}`);
  return response.text();
}

function parseOrFail(text, where) {
  const config = parseProductsConfig(text);
  // A file that lists no ignored repository has a layout this parser does not know; trusting it would allow everything.
  if (config.ignored.size === 0 || config.mapped.size === 0) {
    throw new ScopeError(`${where} lists no products or no ignored repositories; the file layout may have changed, so the swarm will not write`);
  }
  return config;
}

/**
 * Load the products file. `PR_SWARM_PRODUCTS_FILE` (or `file`) names a local copy to use as is, for offline use and
 * tests. Otherwise a copy younger than seven days in the state directory is used, and an older or missing one is
 * fetched again and saved. A fetch that fails is an error: there is no stale or allow-all fallback.
 * @param {object} [env]
 * @param {{file?: string, now?: () => number, fetchText?: (url: string) => Promise<string>}} [options]
 */
export async function loadScopeConfig(env = process.env, { file, now = Date.now, fetchText = fetchProductsText } = {}) {
  const local = file ?? env.PR_SWARM_PRODUCTS_FILE;
  if (local) {
    let text;
    try {
      text = await readFile(local, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') throw new ScopeError(`The products file does not exist: ${local}`);
      throw err;
    }
    return parseOrFail(text, local);
  }
  const cache = path.join(stateDirOf(env), CACHE_FILE);
  const cached = await stat(cache).catch((err) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  if (cached && now() - cached.mtimeMs < PRODUCTS_CACHE_TTL_MS) {
    return parseOrFail(await readFile(cache, 'utf8'), cache);
  }
  let text;
  try {
    text = await fetchText(PRODUCTS_CONFIG_URL);
  } catch (err) {
    if (err instanceof ScopeError || err instanceof ProductsConfigError) {
      throw new ScopeError(`${err.message}. The swarm will not write without the products file; pass --products-file or set PR_SWARM_PRODUCTS_FILE to a local copy.`);
    }
    throw err;
  }
  const config = parseOrFail(text, PRODUCTS_CONFIG_URL);
  await mkdir(path.dirname(cache), { recursive: true });
  await writeFile(cache, text);
  return config;
}

/**
 * The scope of the PDS EN products, as an object the triage and the write gate use.
 * @param {object} [env]
 * @param {Parameters<typeof loadScopeConfig>[1]} [options]
 */
export async function loadScope(env = process.env, options = {}) {
  const config = await loadScopeConfig(env, options);
  return scopeFrom(config, { owners: options.owners ?? ownersFrom(env), hosts: hostsFrom(env) });
}

/** Wrap a parsed products file. Kept apart from loading so a test can build a scope from a string. */
export function scopeFrom(config, { owners, hosts } = {}) {
  return {
    statusOf: (repo) => scopeOf(repo, config, owners, hosts),
    /** Throw unless the repository is a PDS EN product repository. */
    assertWritable(repo) {
      const { status, reason } = scopeOf(repo, config, owners, hosts);
      if (status !== SCOPE.IN) throw new ScopeError(`${repo}: ${reason}; the swarm never writes there`);
    },
  };
}
