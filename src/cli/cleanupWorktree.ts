import fs from 'node:fs';
import path from 'node:path';

import { runGit } from '../git/commit';
import { REPO_ROOT } from '../fs/paths';

interface CleanupOptions { apply?: boolean; residual?: boolean }

/** Only the pipeline's exact sibling checkout is eligible, never an arbitrary path. */
export function inspectCleanup(repoRoot: string, ideaId: string) {
  if (!/^[a-z0-9][a-z0-9-]{0,120}$/.test(ideaId)) throw new Error('Invalid idea id');
  const repo = fs.realpathSync(repoRoot);
  const common = runGit(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: repo }).stdout;
  if (path.resolve(common) !== path.join(repo, '.git')) throw new Error('Run cleanup from the main worktree');
  const target = path.resolve(repo, '..', `nomi-idea-${ideaId}`);
  if (path.dirname(target) !== path.dirname(repo) || target === repo) throw new Error('Unsafe cleanup target');
  const records = runGit(['worktree', 'list', '--porcelain', '-z'], { cwd: repo }).stdout.split('\0\0');
  const entries = records.map((record) => record.split('\0'));
  const registered = entries.find((fields) => fields.includes(`worktree ${target.replace(/\\/g, '/')}`)
    || fields.includes(`worktree ${target}`));
  for (const fields of entries) {
    const location = fields.find((field) => field.startsWith('worktree '))?.slice(9);
    if (location && path.resolve(location) !== target && path.resolve(location).startsWith(target + path.sep)) {
      throw new Error('Target contains another registered worktree');
    }
  }
  const branch = `auto/idea-${ideaId}`;
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (stat && (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(target) !== target)) {
    throw new Error('Cleanup target must be a real directory, not a link/junction');
  }
  if (registered) {
    if (!registered.includes(`branch refs/heads/${branch}`)) throw new Error('Worktree branch does not match idea');
    if (registered.some((field) => field.startsWith('locked'))) throw new Error('Worktree is locked');
    if (!stat) throw new Error('Registered worktree is missing; repair Git registration first');
    const dirty = runGit(['status', '--porcelain', '--untracked-files=all'], { cwd: target }).stdout;
    if (dirty) throw new Error('Worktree has tracked or untracked changes; preserve them before cleanup');
  } else if (stat && fs.existsSync(path.join(target, '.git'))) {
    throw new Error('Unregistered target still contains .git; refusing residual deletion');
  }
  return {
    repo, target, branch,
    state: !stat ? 'absent' : registered ? 'registered' : 'residual',
    head: registered?.find((field) => field.startsWith('HEAD '))?.slice(5) ?? null,
    entries: stat ? fs.readdirSync(target).sort() : [],
    warning: 'All files under this directory, including ignored builds, logs and APKs, will be deleted. Branches are retained. Residual files cannot be checked by Git.',
  };
}

export function cleanupWorktree(repoRoot: string, ideaId: string, options: CleanupOptions = {}) {
  const plan = inspectCleanup(repoRoot, ideaId);
  if (!options.apply || plan.state === 'absent') return { ...plan, deleted: false };
  if (plan.state === 'residual' && !options.residual) throw new Error('Residual directory requires --residual together with --apply');
  // Revalidate immediately before mutation; do not trust a saved preview.
  const current = inspectCleanup(repoRoot, ideaId);
  if (JSON.stringify(current) !== JSON.stringify(plan)) throw new Error('Cleanup target changed; inspect it again');
  if (plan.state === 'registered') {
    const result = runGit(['worktree', 'remove', plan.target], { cwd: plan.repo, allowFail: true });
    if (!result.ok) {
      throw new Error(`Git removal failed: ${result.stderr}. Inspect again; any leftover directory requires explicit --residual. No recursive fallback was attempted.`);
    }
  } else {
    // Native filesystem deletion handles Windows long paths and unlinks nested
    // symlinks rather than traversing them. Never compose deletion across shells.
    fs.rmSync(plan.target, { recursive: true, force: false, maxRetries: 3, retryDelay: 200 });
  }
  if (fs.existsSync(plan.target)) throw new Error('Cleanup incomplete: directory still exists');
  return { ...plan, deleted: true };
}

export function runCleanupCli(args: string[]): number {
  if (args.includes('--help')) {
    console.log('cleanup <idea-id> [--apply] [--residual]\nDefault: preview only. --residual explicitly acknowledges unregistered leftover files.');
    return 0;
  }
  const [ideaId, ...flags] = args;
  if (!ideaId || flags.some((flag) => !['--apply', '--residual'].includes(flag))) {
    throw new Error('Usage: cleanup <idea-id> [--apply] [--residual]');
  }
  console.log(JSON.stringify(cleanupWorktree(REPO_ROOT, ideaId, {
    apply: flags.includes('--apply'), residual: flags.includes('--residual'),
  }), null, 2));
  return 0;
}
