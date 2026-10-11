import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runGit } from '../git/commit';
import type { OpenIdea } from './pickIdea';
import { IDEAS_IN_PROGRESS, REPO_ROOT } from './paths';

const IDEA_BRANCH_PREFIX = 'auto/idea-';

function gitPath(value: string): string {
  return value.split(path.sep).join('/');
}

export function inProgressIdeaPath(root: string, idea: OpenIdea): string {
  if (path.resolve(root) === REPO_ROOT) {
    return path.join(IDEAS_IN_PROGRESS, idea.parsed.frontmatter.id, idea.fileName);
  }
  const inProgressRel = path.relative(REPO_ROOT, IDEAS_IN_PROGRESS);
  if (inProgressRel.startsWith(`..${path.sep}`) || path.isAbsolute(inProgressRel)) {
    throw new Error('worktree mode requires the injected idea state directory to be inside the repository');
  }
  return path.join(root, inProgressRel, idea.parsed.frontmatter.id, idea.fileName);
}

export function ideaClaimBranch(ideaId: string): string {
  return `${IDEA_BRANCH_PREFIX}${ideaId}`;
}

export interface IdeaClaimState {
  branch: string;
  claimed: boolean;
  local: boolean;
  remote: boolean;
  worktreePath?: string;
}

function branchNames(stdout: string, prefix: string): Set<string> {
  return new Set(stdout.split(/\r?\n/).flatMap((line) => {
    const value = line.trim().split(/\s+/).at(-1) ?? '';
    const branch = value.replace(/^refs\/heads\//, '');
    return branch.startsWith(prefix) ? [branch] : [];
  }));
}

function worktreesByBranch(stdout: string): Map<string, string> {
  const result = new Map<string, string>();
  let worktreePath: string | undefined;
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      worktreePath = line.slice('worktree '.length);
    } else if (line.startsWith('branch refs/heads/') && worktreePath) {
      result.set(line.slice('branch refs/heads/'.length), worktreePath);
    } else if (line.length === 0) {
      worktreePath = undefined;
    }
  }
  return result;
}

/** Inspect all claims with one local-ref read and at most one remote-ref read. */
export function inspectIdeaClaims(ideas: readonly OpenIdea[]): Map<string, IdeaClaimState> {
  const localResult = runGit(
    ['for-each-ref', '--format=%(refname:short)', `refs/heads/${IDEA_BRANCH_PREFIX}*`],
    { cwd: REPO_ROOT, allowFail: true },
  );
  const remoteResult = runGit(
    ['for-each-ref', '--format=%(refname:short)', `refs/remotes/origin/${IDEA_BRANCH_PREFIX}*`],
    { cwd: REPO_ROOT, allowFail: true },
  );
  const worktreeResult = runGit(['worktree', 'list', '--porcelain'], { cwd: REPO_ROOT, allowFail: true });
  const localBranches = branchNames(localResult.ok ? localResult.stdout : '', IDEA_BRANCH_PREFIX);
  const remoteBranches = branchNames(
    remoteResult.ok ? remoteResult.stdout.replace(/^origin\//gm, '') : '',
    IDEA_BRANCH_PREFIX,
  );
  const worktrees = worktreesByBranch(worktreeResult.ok ? worktreeResult.stdout : '');

  return new Map(ideas.map((idea) => {
    const id = idea.parsed.frontmatter.id;
    const branch = ideaClaimBranch(id);
    const local = localBranches.has(branch);
    const remote = remoteBranches.has(branch);
    return [id, {
      branch,
      claimed: local || remote,
      local,
      remote,
      worktreePath: worktrees.get(branch),
    }];
  }));
}

export function claimIdeaInPlace(idea: OpenIdea): string {
  const target = inProgressIdeaPath(REPO_ROOT, idea);
  if (fs.existsSync(target)) throw new Error(`idea "${idea.parsed.frontmatter.id}" is already in progress`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.renameSync(idea.filePath, target);
  return target;
}

export function claimIdeaOnBranch(idea: OpenIdea, branch: string): { branch: string; commit: string } {
  const sourceRel = gitPath(path.relative(REPO_ROOT, idea.filePath));
  const targetRel = gitPath(path.relative(REPO_ROOT, inProgressIdeaPath(REPO_ROOT, idea)));
  const existingBranch = runGit(['rev-parse', '--verify', branch], { cwd: REPO_ROOT, allowFail: true });
  if (existingBranch.ok) throw new Error(`local branch '${branch}' already exists`);
  if (!runGit(['cat-file', '-e', `HEAD:${sourceRel}`], { cwd: REPO_ROOT, allowFail: true }).ok) {
    throw new Error(`idea must be committed before creating a worktree: ${sourceRel}`);
  }
  if (!runGit(['diff', '--quiet', 'HEAD', '--', sourceRel], { cwd: REPO_ROOT, allowFail: true }).ok) {
    throw new Error(`idea has uncommitted changes; commit or stash it before creating a worktree: ${sourceRel}`);
  }
  if (runGit(['cat-file', '-e', `HEAD:${targetRel}`], { cwd: REPO_ROOT, allowFail: true }).ok) {
    throw new Error(`idea "${idea.parsed.frontmatter.id}" is already in progress in HEAD`);
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-idea-claim-'));
  const indexPath = path.join(tempDir, 'index');
  const env = { GIT_INDEX_FILE: indexPath };
  try {
    const head = runGit(['rev-parse', 'HEAD'], { cwd: REPO_ROOT }).stdout;
    const blob = runGit(['rev-parse', `HEAD:${sourceRel}`], { cwd: REPO_ROOT }).stdout;
    runGit(['read-tree', 'HEAD'], { cwd: REPO_ROOT, env });
    runGit(['update-index', '--force-remove', '--', sourceRel], { cwd: REPO_ROOT, env });
    runGit(['update-index', '--add', '--cacheinfo', '100644', blob, targetRel], { cwd: REPO_ROOT, env });
    const tree = runGit(['write-tree'], { cwd: REPO_ROOT, env }).stdout;
    const message = [
      `idea: start ${idea.parsed.frontmatter.id}`,
      '',
      '- Mark the executable plan in progress before implementation starts',
    ].join('\n');
    const commit = runGit(['commit-tree', tree, '-p', head, '-m', message], { cwd: REPO_ROOT }).stdout;
    const emptyOid = '0'.repeat(head.length);
    const claim = runGit(
      ['update-ref', `refs/heads/${branch}`, commit, emptyOid],
      { cwd: REPO_ROOT, allowFail: true },
    );
    if (!claim.ok) {
      throw new Error(`idea branch '${branch}' was claimed concurrently; reuse the existing task/worktree`);
    }
    return { branch, commit };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

export function checkoutClaimedWorktree(branch: string, worktreePath: string): void {
  if (fs.existsSync(worktreePath)) throw new Error(`worktree already exists: ${worktreePath}`);
  try {
    runGit(['worktree', 'add', worktreePath, branch], { cwd: REPO_ROOT });
  } catch (error) {
    runGit(['update-ref', '-d', `refs/heads/${branch}`], { cwd: REPO_ROOT, allowFail: true });
    throw error;
  }
}
