/**
 * Fetch and cache available AI model IDs per agent source.
 *
 *   npm run auto:models                          # list copilot models (default)
 *   npm run auto:models -- --agent opencode      # list opencode models
 *   npm run auto:models -- --json                # JSON array output
 *   npm run auto:models -- --refresh             # force re-fetch, ignoring cache
 *
 * Cache:
 *   copilot  -> ~/.copilot/nomi-models-cache.json     (TTL: 7 days)
 *   opencode -> ~/.opencode/nomi-models-cache.json    (TTL: 7 days)
 *
 * Fetch strategy:
 *   copilot  — spawn the copilot CLI with a minimal prompt asking for the
 *              model list as JSON. This costs a small number of tokens once
 *              per week; all subsequent calls are served from the local cache
 *              file at zero cost.
 *   opencode — `opencode models` returns the full provider/model list directly
 *              without any LLM call, so the cache is just a network-IO and
 *              startup-time optimisation, not a cost optimisation.
 *
 * Other scripts can import `loadCachedModelsForAdapter(adapter)` to read the
 * cache without spawning anything. The legacy `loadCachedModels()` helper is
 * preserved for backward compatibility and always reads the copilot cache.
 */

import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export type ModelAdapter = 'copilot' | 'opencode';

const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

function cacheFileFor(adapter: ModelAdapter): string {
  if (adapter === 'opencode') {
    return join(homedir(), '.opencode', 'nomi-models-cache.json');
  }
  return join(homedir(), '.copilot', 'nomi-models-cache.json');
}

const IS_WINDOWS = process.platform === 'win32';
const COPILOT_BIN = IS_WINDOWS ? 'copilot.cmd' : 'copilot';
const OPENCODE_BIN = IS_WINDOWS ? 'opencode.cmd' : 'opencode';

// ---------------------------------------------------------------------------
// Cache helpers
// ---------------------------------------------------------------------------

interface ModelsCache {
  models: string[];
  fetchedAt: number;
}

/**
 * Read the copilot cache from disk. Backward-compatible alias — kept for
 * existing callers (e.g. `elevate.ts`) that only ever dealt with copilot.
 * Returns null if missing, invalid, or expired (unless `allowStale`).
 */
export function loadCachedModels(opts: { allowStale?: boolean } = {}): string[] | null {
  return loadCachedModelsForAdapter('copilot', opts);
}

/** Read the cache for a specific adapter. */
export function loadCachedModelsForAdapter(
  adapter: ModelAdapter,
  opts: { allowStale?: boolean } = {},
): string[] | null {
  const file = cacheFileFor(adapter);
  try {
    const raw = readFileSync(file, 'utf8');
    const cache = JSON.parse(raw) as ModelsCache;
    if (!Array.isArray(cache.models) || typeof cache.fetchedAt !== 'number') return null;
    const age = Date.now() - cache.fetchedAt;
    if (!opts.allowStale && age > CACHE_TTL_MS) return null;
    return cache.models;
  } catch {
    return null;
  }
}

function saveCacheFor(adapter: ModelAdapter, models: string[]): void {
  const file = cacheFileFor(adapter);
  const cache: ModelsCache = { models, fetchedAt: Date.now() };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(cache, null, 2), 'utf8');
}

// ---------------------------------------------------------------------------
// Fetch from CLI
// ---------------------------------------------------------------------------

/** Quote a single arg for cmd.exe (Windows shell:true path). */
function quoteCmdArg(arg: string): string {
  return '"' + arg.replace(/%/g, '%%').replace(/"/g, '""') + '"';
}

/**
 * Spawn the copilot CLI with a small prompt requesting model IDs as JSON.
 * This consumes a small number of tokens — results are cached for 7 days.
 */
function fetchModelsFromCopilot(): string[] {
  const PROMPT =
    'Output ONLY a JSON array of all currently available AI model ID strings. ' +
    'No explanation, no markdown, no extra text. Example: ["gpt-4.1","claude-sonnet-4-5"]';

  const args = [
    '-p', PROMPT,
    '--no-auto-update',
    '--no-ask-user',
    '-s',
    '--log-level', 'error',
    '--no-color',
  ];

  const spawnCmd = IS_WINDOWS ? [COPILOT_BIN, ...args].map(quoteCmdArg).join(' ') : COPILOT_BIN;
  const spawnArgs = IS_WINDOWS ? [] : args;

  const result = spawnSync(spawnCmd, spawnArgs, {
    encoding: 'utf8',
    shell: IS_WINDOWS,
    timeout: 60_000,
  });

  if (result.error || result.status !== 0) {
    const err = result.error?.message ?? result.stderr?.split('\n')[0] ?? 'unknown error';
    throw new Error(`list-models: copilot CLI error: ${err}`);
  }

  const raw = (result.stdout ?? '').trim();
  const jsonMatch = raw.match(/\[[\s\S]*\]/);
  if (!jsonMatch) {
    throw new Error(`list-models: could not parse model list from CLI output:\n${raw.substring(0, 300)}`);
  }

  let models: string[];
  try {
    models = JSON.parse(jsonMatch[0]) as string[];
  } catch {
    throw new Error(`list-models: invalid JSON from CLI:\n${jsonMatch[0].substring(0, 200)}`);
  }

  if (!models.length) throw new Error('list-models: CLI returned an empty model list');
  return models.filter(Boolean).sort();
}

/**
 * Spawn `opencode models` (synchronous) and parse its newline-delimited output.
 * No LLM call is made — opencode reads its provider config directly. Output
 * already includes the provider prefix when present (`minimax-cn/MiniMax-M2.7`)
 * and omits it for built-ins (`opencode/big-pickle`); we keep as-is so the
 * strings are drop-in values for `opencode run --model <provider/model>`.
 */
function fetchModelsFromOpencode(): string[] {
  const args = ['models'];

  const spawnCmd = IS_WINDOWS
    ? [OPENCODE_BIN, ...args].map(quoteCmdArg).join(' ')
    : OPENCODE_BIN;
  const spawnArgs = IS_WINDOWS ? [] : args;

  const result = spawnSync(spawnCmd, spawnArgs, {
    encoding: 'utf8',
    shell: IS_WINDOWS,
    timeout: 30_000,
  });

  if (result.error || result.status !== 0) {
    const err = result.error?.message ?? result.stderr?.split('\n')[0] ?? 'unknown error';
    throw new Error(`list-models: opencode CLI error: ${err}`);
  }

  const lines = (result.stdout ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  // Each non-empty line should be a model id (optionally `provider/model`).
  const models = lines.filter((l) => /^[A-Za-z0-9_.\-]+(?:\/[A-Za-z0-9_.\-]+)?$/.test(l));
  if (!models.length) {
    throw new Error(
      `list-models: could not parse model list from opencode output:\n${(result.stdout ?? '').substring(0, 300)}`,
    );
  }
  return models.sort();
}

// ---------------------------------------------------------------------------
// Main export — usable by other scripts
// ---------------------------------------------------------------------------

/**
 * Return the model list for `adapter`, using cache when fresh.
 * Pass `refresh: true` to force a CLI fetch regardless of cache age.
 * Backward-compatible default: `adapter = 'copilot'`.
 */
export async function getModels(
  opts: { refresh?: boolean; adapter?: ModelAdapter } = {},
): Promise<string[]> {
  const adapter = opts.adapter ?? 'copilot';
  if (!opts.refresh) {
    const cached = loadCachedModelsForAdapter(adapter);
    if (cached) return cached;
  }
  const models = adapter === 'opencode' ? fetchModelsFromOpencode() : fetchModelsFromCopilot();
  saveCacheFor(adapter, models);
  return models;
}

// ---------------------------------------------------------------------------
// CLI entry point
// ---------------------------------------------------------------------------

function parseCli(argv: string[]): {
  adapter: ModelAdapter;
  json: boolean;
  refresh: boolean;
  help: boolean;
} {
  const opts = {
    adapter: 'copilot' as ModelAdapter,
    json: false,
    refresh: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--agent') {
      const next = argv[++i];
      if (next !== 'copilot' && next !== 'opencode') {
        throw new Error(`Unknown --agent: ${next} (expected: copilot | opencode)`);
      }
      opts.adapter = next;
    } else if (a === '--json') {
      opts.json = true;
    } else if (a === '--refresh') {
      opts.refresh = true;
    } else if (a === '--help' || a === '-h') {
      opts.help = true;
    }
  }
  return opts;
}

function printHelp(): void {
  console.log(`Usage: idea-pipeline models [options]

Options:
  --agent <id>     copilot | opencode   (default: copilot)
  --json           Output a single JSON array instead of the pretty list.
  --refresh        Ignore the cache and re-fetch from the CLI.
  --help, -h       Show this message.
`);
}

/** Unified package CLI entry used by `idea-pipeline models`. */
export async function runModelsCli(argv: string[]): Promise<number> {
  let cli;
  try {
    cli = parseCli(argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    printHelp();
    return 1;
  }
  if (cli.help) {
    printHelp();
    return 0;
  }
  const wasAlreadyCached = !cli.refresh && loadCachedModelsForAdapter(cli.adapter) !== null;
  try {
    const models = await getModels({ refresh: cli.refresh, adapter: cli.adapter });
    if (cli.json) {
      console.log(JSON.stringify(models));
    } else {
      const label = wasAlreadyCached ? '(cached)' : '(freshly fetched and cached)';
      console.log(`Available models (${cli.adapter}): ${label}`);
      for (const model of models) console.log(`  ${model}`);
    }
    return 0;
  } catch (error) {
    const stale = loadCachedModelsForAdapter(cli.adapter, { allowStale: true });
    if (stale) {
      process.stderr.write(`list-models: fetch failed; using stale cache\n`);
      if (cli.json) console.log(JSON.stringify(stale));
      else for (const model of stale) console.log(`  ${model}`);
      return 0;
    }
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (process.argv[1] && process.argv[1].includes('list-models')) {
  let cli;
  try {
    cli = parseCli(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    printHelp();
    process.exit(1);
  }
  if (cli.help) {
    printHelp();
    process.exit(0);
  }

  // Detect whether the caller already cached the model list, so the
  // "(cached)" label is accurate even after we refactor the implementation.
  const wasAlreadyCached = !cli.refresh && loadCachedModelsForAdapter(cli.adapter) !== null;

  (async () => {
    const models = await getModels({ refresh: cli.refresh, adapter: cli.adapter });
    if (cli.json) {
      console.log(JSON.stringify(models));
    } else {
      const label = wasAlreadyCached
        ? '(cached — run with --refresh to update)'
        : '(freshly fetched and cached)';
      console.log(`Available models (${cli.adapter}): ${label}`);
      for (const m of models) {
        console.log(`  ${m}`);
      }
    }
  })().catch((err: unknown) => {
    // On fetch failure, fall back to stale cache rather than hard-crashing.
    const stale = loadCachedModelsForAdapter(cli.adapter, { allowStale: true });
    if (stale) {
      process.stderr.write(
        `list-models: fetch failed (${err instanceof Error ? err.message : String(err)}); using stale cache\n`,
      );
      if (cli.json) {
        console.log(JSON.stringify(stale));
      } else {
        console.log(`Available models (${cli.adapter}): (stale cache — fetch failed)`);
        for (const m of stale) console.log(`  ${m}`);
      }
      process.exit(0);
    }
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
