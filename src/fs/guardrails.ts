/**
 * Guardrails — paths the agent is not allowed to modify, and a SAFE working
 * tree reset that does NOT delete arbitrary untracked files (which would risk
 * blowing away the user's in-progress work).
 *
 * Lesson learned: `git clean -fd` is too aggressive — it nukes any untracked
 * directory the agent (or anyone else) may have created, including test
 * scaffolding files that were meant to live on after a dry run. We only
 * revert tracked changes and explicitly delete the few transient files the
 * pipeline itself produces.
 */

import fs from 'node:fs';
import path from 'node:path';

import { listChangedPaths, runGit } from '../git/commit';

export const FORBIDDEN_PATH_PREFIXES: readonly string[] = [
  'patches/',
  'generated/',
  'android/',
  'ios/',
  'node_modules/',
  'dist/',
  'dev-apps/__db.json',
  'dev-apps/__secrets.json',
];

export const FORBIDDEN_PATH_SUFFIXES: readonly string[] = ['.lock'];

/** Files the pipeline itself owns and is allowed to delete on reset. */
const TRANSIENT_FILES: readonly string[] = ['.commit-summary.md'];

export function findForbiddenChanges(cwd: string): string[] {
  const changed = listChangedPaths(cwd);
  return changed.filter((p) => {
    const normalized = p.replace(/\\/g, '/');
    if (FORBIDDEN_PATH_PREFIXES.some((prefix) => normalized.startsWith(prefix))) return true;
    if (FORBIDDEN_PATH_SUFFIXES.some((suffix) => normalized.endsWith(suffix))) return true;
    return false;
  });
}

/**
 * Revert tracked-file changes and delete known transient files. Does NOT
 * delete arbitrary untracked files — by design.
 *
 * If you need to inspect what the agent wrote during a dry run, look at
 * `git status` afterwards.
 */
export function safeResetWorkingTree(cwd: string): void {
  runGit(['checkout', '--', '.'], { cwd, allowFail: true });
  for (const rel of TRANSIENT_FILES) {
    const abs = path.join(cwd, rel);
    if (fs.existsSync(abs)) {
      try {
        fs.unlinkSync(abs);
      } catch {
        /* best-effort */
      }
    }
  }
}
