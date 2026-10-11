/** Filesystem paths injected by the consuming repository's CLI shim. */

import path from 'node:path';

const injectedRepoRoot = process.env.NOMI_IDEA_PIPELINE_REPO_ROOT ?? process.cwd();
export const REPO_ROOT = path.resolve(injectedRepoRoot);
const injectedStateDir = process.env.NOMI_IDEA_PIPELINE_STATE_DIR ?? 'ideas';
export const IDEAS_ROOT = path.isAbsolute(injectedStateDir)
  ? path.resolve(injectedStateDir)
  : path.resolve(REPO_ROOT, injectedStateDir);

export const IDEAS_OPEN = path.join(IDEAS_ROOT, 'open');
export const IDEAS_IN_PROGRESS = path.join(IDEAS_ROOT, 'in-progress');
export const IDEAS_DONE = path.join(IDEAS_ROOT, 'done');
export const IDEAS_FAILED = path.join(IDEAS_ROOT, 'failed');

export function logFileFor(ideaId: string): string {
  return path.join(IDEAS_IN_PROGRESS, `${ideaId}.log`);
}

export function ideaDoneDir(ideaId: string): string {
  return path.join(IDEAS_DONE, ideaId);
}

export function archivedLogFileFor(ideaId: string, state: 'done' | 'failed'): string {
  return state === 'done'
    ? path.join(IDEAS_DONE, ideaId, `${ideaId}.log`)
    : path.join(IDEAS_FAILED, `${ideaId}.log`);
}
