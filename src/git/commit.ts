/**
 * Git wrapper for the auto-pipeline.
 *
 * Kept tiny on purpose — the runner only needs:
 *   - inspect current branch / clean tree
 *   - move idea files between state folders (claim → done/failed)
 *   - create a feature branch and commit/push
 *
 * All git operations go through `runGit` so logs are uniform.
 */

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ALLOWED_PREFIXES: ReadonlySet<string> = new Set(['feat', 'fix', 'chore', 'docs']);

// Git hooks export repository-local variables such as GIT_INDEX_FILE. Those
// values must not leak into commands targeting an injected fixture repository
// or a newly created worktree. Keep this aligned with
// `git rev-parse --local-env-vars`; explicit per-command overrides are applied
// after these inherited values are removed.
export const REPOSITORY_LOCAL_GIT_ENV = [
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_CONFIG',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
  'GIT_DIR',
  'GIT_GRAFT_FILE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_INTERNAL_SUPER_PREFIX',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_OBJECT_DIRECTORY',
  'GIT_PREFIX',
  'GIT_REPLACE_REF_BASE',
  'GIT_SHALLOW_FILE',
  'GIT_WORK_TREE',
] as const;

// The repository CLI injects this path for the pipeline process itself. It is
// not repository-local from Git's perspective, but must not reach Git hooks:
// hook validation runs the pipeline's fixture tests, which would otherwise
// reuse the real repository instead of creating a disposable fixture root.
export const PIPELINE_LOCAL_GIT_ENV = [
  'NOMI_IDEA_PIPELINE_REPO_ROOT',
] as const;

export function clearRepositoryLocalGitEnvironment(env: NodeJS.ProcessEnv = process.env): void {
  for (const key of REPOSITORY_LOCAL_GIT_ENV) {
    delete env[key];
  }
}

function isolatedGitEnvironment(overrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...process.env };
  clearRepositoryLocalGitEnvironment(env);
  for (const key of PIPELINE_LOCAL_GIT_ENV) {
    delete env[key];
  }
  return { ...env, ...overrides, GIT_TERMINAL_PROMPT: '0' };
}

export interface GitResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

export function runGit(args: string[], opts: { cwd: string; allowFail?: boolean; env?: NodeJS.ProcessEnv } = { cwd: process.cwd() }): GitResult {
  const out = spawnSync('git', args, {
    cwd: opts.cwd,
    encoding: 'utf8',
    env: isolatedGitEnvironment(opts.env),
  });
  const result: GitResult = {
    ok: out.status === 0,
    stdout: (out.stdout ?? '').trim(),
    stderr: (out.stderr ?? '').trim(),
    exitCode: out.status,
  };
  if (!result.ok && !opts.allowFail) {
    const tail = result.stderr || result.stdout;
    throw new Error(`git ${args.join(' ')} failed (exit ${result.exitCode}):\n${tail}`);
  }
  return result;
}

export function currentBranch(cwd: string): string {
  return runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd }).stdout;
}

export function isWorkingTreeClean(cwd: string): boolean {
  return runGit(['status', '--porcelain', '--untracked-files=all'], { cwd }).stdout.length === 0;
}

/** Never publish through origin into another local checkout's shared refs. */
export function assertSafeOrigin(cwd: string, git: typeof runGit = runGit): void {
  const urls = git(['remote', 'get-url', '--push', '--all', 'origin'], { cwd }).stdout.split(/\r?\n/).filter(Boolean);
  if (urls.length !== 1) throw new Error('origin must have exactly one push destination');
  const url = urls[0]!;
  let local: string | undefined;
  if (url.startsWith('file:')) local = fileURLToPath(url);
  else if (path.isAbsolute(url) || !/^[^/\\]+:/.test(url)) local = path.resolve(cwd, url);
  if (local && git(['rev-parse', '--is-bare-repository'], { cwd: local }).stdout !== 'true') {
    throw new Error('origin points to a local working repository; use the intended remote or a dedicated bare repository');
  }
}

export function hasUnstagedChanges(cwd: string): boolean {
  return runGit(['status', '--porcelain'], { cwd }).stdout.length > 0;
}

export function listChangedPaths(cwd: string): string[] {
  const out = runGit(['status', '--porcelain'], { cwd }).stdout;
  if (out.length === 0) return [];
  return out
    .split(/\r?\n/)
    .map((line) => {
      // runGit trims stdout, so an unstaged first line (` M path`) arrives as
      // `M path`; later lines retain the standard two-column status prefix.
      if (/^[ MADRCU?!]{2} /.test(line)) return line.slice(3).trim();
      if (/^[MADRCU] /.test(line)) return line.slice(2).trim();
      return line.trim();
    })
    .filter((l) => l.length > 0);
}

export interface CommitSummary {
  prefix: string;
  title: string;
  bullets: string[];
}

export function parseCommitSummary(raw: string): CommitSummary {
  // Tolerant parse — accept arbitrary case/whitespace and fall back to defaults.
  const lines = raw.split(/\r?\n/);
  let prefix: string | null = null;
  let title: string | null = null;
  let i = 0;
  for (; i < lines.length; i++) {
    const line = (lines[i] ?? '').trim();
    if (line.length === 0) continue;
    if (line.startsWith('---')) {
      i++;
      break;
    }
    const m = /^(\w+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = (m[1] ?? '').toLowerCase();
    const value = (m[2] ?? '').trim();
    if (key === 'prefix') prefix = value;
    else if (key === 'title') title = value;
  }

  const bulletLines = lines.slice(i).filter((l) => l.trim().length > 0);
  const bullets = bulletLines.map((l) => l.replace(/^[-*]\s*/, '').trim()).filter((l) => l.length > 0);

  if (!prefix || !ALLOWED_PREFIXES.has(prefix)) {
    prefix = 'chore';
  }
  if (!title || title.length === 0) {
    title = 'auto-pipeline change';
  }
  return { prefix, title, bullets };
}

export function formatCommitMessage(summary: CommitSummary): string {
  const head = `${summary.prefix}: ${summary.title}`;
  if (summary.bullets.length === 0) return head;
  const body = summary.bullets.map((b) => `- ${b}`).join('\n');
  return `${head}\n\n${body}`;
}
