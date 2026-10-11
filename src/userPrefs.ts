/**
 * Per-user skill preferences.
 *
 * Stored at `ideas/.user-preferences.json` (gitignored). Skills consult this
 * when the idea file's frontmatter is silent — that's how a new user gets
 * asked "which agent should the pipeline use?" exactly once and then the
 * choice sticks.
 *
 * Schema is intentionally tiny. Adding fields here is cheap; the only contract
 * is that `loadUserPreferences()` never throws for a missing file.
 */

import fs from 'node:fs';
import path from 'node:path';

import type { CodeAgentId } from './agentAdapter';
import { isCodeAgentId } from './agentAdapter';
import { IDEAS_ROOT } from './fs/paths';

export type UserAgentId = CodeAgentId;

/**
 * BCP 47 / IETF language tags the skills default to when writing idea
 * bodies. Mirrors how `defaultAgent`/`defaultModel` are recorded: the user
 * is asked once, the answer sticks in `ideas/.user-preferences.json`,
 * and individual ideas can still override per-write.
 *
 * Why BCP 47 and not the bare ISO 639-1 codes (`zh`, `en`)? `zh` is a
 * "macrolanguage" that lumps Simplified, Traditional, and Cantonese
 * together — a `zh-TW` user would be unhappy if every idea arrived in
 * Simplified Chinese. BCP 47 tags like `zh-CN` (Simplified, mainland) /
 * `zh-TW` (Traditional, Taiwan) make the choice unambiguous. The set is
 * still tiny on purpose; extend `ALLOWED_LANGUAGES` and
 * `LEGACY_LANGUAGE_ALIASES` together when adding new ones.
 */
export type UserLanguageId = 'zh-CN' | 'zh-TW' | 'en' | 'en-US' | 'en-GB';

const ALLOWED_LANGUAGES = new Set<UserLanguageId>([
  'zh-CN',
  'zh-TW',
  'en',
  'en-US',
  'en-GB',
]);

/**
 * Coerce a free-form value (typically from disk or CLI argv) into the
 * canonical BCP 47 form. Returns `null` for anything unrecognised so the
 * caller can surface a typed error.
 */
export function normalizeLanguageId(value: unknown): UserLanguageId | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return ALLOWED_LANGUAGES.has(trimmed as UserLanguageId)
    ? (trimmed as UserLanguageId)
    : null;
}

export function isUserLanguageId(value: unknown): value is UserLanguageId {
  return normalizeLanguageId(value) !== null;
}

export interface UserPreferences {
  /** Default code agent the pipeline should run when the idea has none. */
  defaultAgent?: UserAgentId;
  /** Default model string. For opencode use `provider/model`. */
  defaultModel?: string;
  /**
   * Default output language for skill-written idea bodies (titles, prose,
   * comments). Frontmatter keys stay English regardless — the schema parser
   * doesn't care about language. Mirrors the `defaultAgent`/`defaultModel`
   * affordance: recorded once, applied to every idea the skills author
   * thereafter, overrideable per-call by passing the language explicitly.
   */
  defaultLanguage?: UserLanguageId;
  /** ISO timestamp of the last successful write. Informational only. */
  updatedAt?: string;
}

const PREFS_FILE = path.join(IDEAS_ROOT, '.user-preferences.json');

/** Allowed keys we accept from the on-disk file. Anything else is dropped. */
const ALLOWED_KEYS = new Set<keyof UserPreferences>([
  'defaultAgent',
  'defaultModel',
  'defaultLanguage',
  'updatedAt',
]);

/** Read preferences from disk. Returns `{}` if the file does not exist yet. */
export function loadUserPreferences(): UserPreferences {
  let raw: string;
  try {
    raw = fs.readFileSync(PREFS_FILE, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new Error(`userPrefs: failed to read ${PREFS_FILE}: ${(err as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`userPrefs: ${PREFS_FILE} is not valid JSON: ${(err as Error).message}`);
  }
  return validatePrefs(parsed);
}

/** Persist `patch` on top of the existing preferences. Returns the full record. */
export function saveUserPreferences(patch: Partial<Omit<UserPreferences, 'updatedAt'>>): UserPreferences {
  const current = loadUserPreferences();
  const next: UserPreferences = {
    ...current,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  validatePrefs(next);
  fs.mkdirSync(path.dirname(PREFS_FILE), { recursive: true });
  fs.writeFileSync(PREFS_FILE, JSON.stringify(next, null, 2) + '\n', 'utf8');
  return next;
}

function validatePrefs(value: unknown): UserPreferences {
  if (value === null || value === undefined) return {};
  if (typeof value !== 'object') {
    throw new Error(`userPrefs: expected an object, got ${typeof value}`);
  }
  const raw = value as Record<string, unknown>;
  const out: UserPreferences = {};

  if ('defaultAgent' in raw) {
    const v = raw.defaultAgent;
    if (!isCodeAgentId(v)) {
      throw new Error(`userPrefs: defaultAgent must be a code-agent identifier, got ${JSON.stringify(v)}`);
    }
    out.defaultAgent = v;
  }
  if ('defaultModel' in raw) {
    const v = raw.defaultModel;
    if (typeof v !== 'string' || v.length === 0) {
      throw new Error(`userPrefs: defaultModel must be a non-empty string`);
    }
    out.defaultModel = v;
  }
  if ('defaultLanguage' in raw) {
    const normalized = normalizeLanguageId(raw.defaultLanguage);
    if (!normalized) {
      const allowed = [...ALLOWED_LANGUAGES].map((l) => JSON.stringify(l)).join(' | ');
      throw new Error(
        `userPrefs: defaultLanguage must be one of ${allowed}, got ${JSON.stringify(raw.defaultLanguage)}`,
      );
    }
    out.defaultLanguage = normalized;
  }
  if ('updatedAt' in raw) {
    const v = raw.updatedAt;
    if (typeof v !== 'string') {
      throw new Error(`userPrefs: updatedAt must be an ISO string`);
    }
    out.updatedAt = v;
  }

  // Drop any unknown keys so a hand-edited file can't smuggle garbage in.
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_KEYS.has(key as keyof UserPreferences)) {
      // Soft-ignore unknown keys rather than failing — keeps the file forward-compatible.
      // (We just don't propagate them into `out`.)
    }
  }
  return out;
}

/** Absolute path to the on-disk preferences file. Exposed for skills / docs. */
export const USER_PREFS_FILE = PREFS_FILE;

/* -------------------------------------------------------------------------- */
/* CLI entry point                                                            */
/* -------------------------------------------------------------------------- */
/**
 * Tiny CLI so skills / humans can read or update preferences without writing
 * a TypeScript one-liner.
 *
 *   idea-pipeline prefs show
 *   idea-pipeline prefs set-default-agent opencode
 *   idea-pipeline prefs set-default-model <name>
 *   idea-pipeline prefs clear
 *
 * Output is JSON for `show`; plain text for the mutators. Exits 0 on success.
 */

type Command =
  | { kind: 'show' }
  | { kind: 'set-default-agent'; agent: UserAgentId }
  | { kind: 'set-default-model'; model: string }
  | { kind: 'set-default-language'; language: UserLanguageId }
  | { kind: 'clear' };

function parseCli(argv: string[]): Command {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case undefined:
    case 'show':
      return { kind: 'show' };
    case 'set-default-agent': {
      const v = rest[0];
      if (!isCodeAgentId(v)) {
        throw new Error(`set-default-agent expects a code-agent identifier, got ${JSON.stringify(v)}`);
      }
      return { kind: 'set-default-agent', agent: v };
    }
    case 'set-default-model': {
      const v = rest[0];
      if (!v || v.length === 0) {
        throw new Error(`set-default-model expects a non-empty model id`);
      }
      return { kind: 'set-default-model', model: v };
    }
    case 'set-default-language': {
      const normalized = normalizeLanguageId(rest[0]);
      if (!normalized) {
        const allowed = [...ALLOWED_LANGUAGES].map((l) => JSON.stringify(l)).join(' | ');
        throw new Error(
          `set-default-language expects one of ${allowed}, got ${JSON.stringify(rest[0])}`,
        );
      }
      return { kind: 'set-default-language', language: normalized };
    }
    case 'clear':
      return { kind: 'clear' };
    case '--help':
    case '-h':
      printCliHelp();
      process.exit(0);
      return { kind: 'show' }; // unreachable
    default:
      throw new Error(`Unknown command: ${JSON.stringify(cmd)}`);
  }
}

function printCliHelp(): void {
  console.log(`Usage: idea-pipeline prefs <command>

Commands:
  show                              Print current preferences as JSON.
  set-default-agent <id>            e.g. codex | claude-code | pi | a registered CLI agent
  set-default-model <name>          e.g. gpt-4.1 or provider/model
  set-default-language <bcp47>      ${[...ALLOWED_LANGUAGES].join(' | ')}  (BCP 47 tag, e.g. zh-CN)
  clear                             Reset to {} (deletes the file).
  --help, -h                        Show this message.

File: ${USER_PREFS_FILE}
`);
}

function runCli(cmd: Command): number {
  switch (cmd.kind) {
    case 'show':
      console.log(JSON.stringify(loadUserPreferences(), null, 2));
      return 0;
    case 'set-default-agent':
      console.log(JSON.stringify(saveUserPreferences({ defaultAgent: cmd.agent }), null, 2));
      return 0;
    case 'set-default-model':
      console.log(JSON.stringify(saveUserPreferences({ defaultModel: cmd.model }), null, 2));
      return 0;
    case 'set-default-language':
      console.log(
        JSON.stringify(saveUserPreferences({ defaultLanguage: cmd.language }), null, 2),
      );
      return 0;
    case 'clear': {
      try {
        fs.unlinkSync(USER_PREFS_FILE);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      console.log('cleared');
      return 0;
    }
  }
}

/** Unified package CLI entry used by `idea-pipeline prefs`. */
export function runPreferencesCli(argv: string[]): number {
  if (argv[0] === '--help' || argv[0] === '-h') {
    printCliHelp();
    return 0;
  }
  try {
    return runCli(parseCli(argv));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    printCliHelp();
    return 1;
  }
}

if (process.argv[1] && process.argv[1].endsWith('userPrefs.ts')) {
  try {
    const exit = runCli(parseCli(process.argv.slice(2)));
    process.exit(exit);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    printCliHelp();
    process.exit(1);
  }
}
