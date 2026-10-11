import path from 'node:path';

import {
  checkoutClaimedWorktree,
  claimIdeaInPlace,
  claimIdeaOnBranch,
  ideaClaimBranch,
  inProgressIdeaPath,
} from '../fs/claimIdea';
import { findAnyIdeaById, type OpenIdea } from '../fs/pickIdea';
import { REPO_ROOT } from '../fs/paths';
import { listChangedPaths, runGit } from '../git/commit';

export type StartLocation = 'current' | 'worktree' | 'claim-only';

export interface StartOptions {
  ideaId: string;
  location: StartLocation;
  json: boolean;
  publishClaim: boolean;
}

export interface SourceWorkingTreeState {
  branch: string;
  head: string;
  dirty: boolean;
  changedPaths: string[];
  changesIncluded: false;
}

export interface ImplementationHandoff {
  kind: 'worktree' | 'claim-only';
  implementationMode: 'current-agent';
  sourceRepoRoot: string;
  startingBranch: string;
  claimCommit: string;
  claimPublished: boolean;
  ideaRelativePath: string;
  worktreePath?: string;
  title: string;
  prompt: string;
  sourceWorkingTree: SourceWorkingTreeState;
}

export interface StartResult {
  ideaId: string;
  title: string;
  location: StartLocation;
  ideaPath?: string;
  ideaRelativePath: string;
  branch?: string;
  worktreePath?: string;
  handoff?: ImplementationHandoff;
}

export interface WorktreeLifecycleOptions {
  publishClaim?: boolean;
  emit?: (message: string) => void;
}

export function parseStartOptions(argv: string[]): StartOptions {
  const locations = [
    ['--current', 'current'],
    ['--worktree', 'worktree'],
    ['--claim-only', 'claim-only'],
  ] as const;
  const selected = locations.filter(([flag]) => argv.includes(flag));
  if (selected.length !== 1) {
    throw new Error('ideas:start requires exactly one of --current, --worktree or --claim-only');
  }
  const ideaId = argv.find((value) => !value.startsWith('--'));
  if (!ideaId) throw new Error('ideas:start requires an idea id');
  const known = new Set<string>([...locations.map(([flag]) => flag), '--json', '--publish-claim']);
  const unknown = argv.filter((value) => value.startsWith('--') && !known.has(value));
  if (unknown.length > 0) throw new Error(`unknown ideas:start option: ${unknown[0]}`);
  const publishClaim = argv.includes('--publish-claim');
  if (selected[0]![1] === 'current' && publishClaim) {
    throw new Error('--publish-claim requires --worktree or --claim-only');
  }
  return { ideaId, location: selected[0]![1], json: argv.includes('--json'), publishClaim };
}

export class StartRun {
  private idea?: OpenIdea;
  private branch?: string;
  private claimCommit?: string;
  private claimPublished = false;
  private worktreePath?: string;
  private ideaRelativePath?: string;
  private sourceWorkingTree?: SourceWorkingTreeState;
  ideaPath?: string;

  constructor(
    readonly options: StartOptions,
    private readonly emit: (message: string) => void = console.log,
  ) {}

  assertPlan(): void {
    const idea = findAnyIdeaById(this.options.ideaId);
    if (!idea) throw new Error(`idea "${this.options.ideaId}" not found in ideas/open/`);
    if (idea.parsed.frontmatter.type !== 'plan') {
      throw new Error(`idea "${this.options.ideaId}" is still a spark; run ideas:elevate first`);
    }
    this.idea = idea;
  }

  claimInProgress(): void {
    if (!this.idea) throw new Error('ideas:start assert-plan must run before claim-in-progress');
    if (this.options.location === 'current') {
      this.ideaPath = claimIdeaInPlace(this.idea);
      this.ideaRelativePath = path.relative(REPO_ROOT, this.ideaPath);
      this.announce(`[ideas:start] claimed ${this.idea.parsed.frontmatter.id} in current working tree`);
      this.announce(`[ideas:start] idea: ${this.ideaRelativePath}`);
      return;
    }
    const id = this.idea.parsed.frontmatter.id;
    const branch = ideaClaimBranch(id);
    const remote = runGit(['ls-remote', '--exit-code', '--heads', 'origin', branch], {
      cwd: REPO_ROOT,
      allowFail: true,
    });
    if (remote.ok) throw new Error(`remote branch '${branch}' already exists; the idea may already be claimed`);
    const claim = claimIdeaOnBranch(this.idea, branch);
    this.branch = branch;
    this.claimCommit = claim.commit;
    this.ideaRelativePath = path.relative(REPO_ROOT, inProgressIdeaPath(REPO_ROOT, this.idea));
    this.announce(`[ideas:start] claimed ${id} on ${branch} before worktree creation`);

    const changedPaths = listChangedPaths(REPO_ROOT);
    this.sourceWorkingTree = {
      branch: runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: REPO_ROOT }).stdout,
      head: runGit(['rev-parse', 'HEAD'], { cwd: REPO_ROOT }).stdout,
      dirty: changedPaths.length > 0,
      changedPaths,
      changesIncluded: false,
    };
    if (this.sourceWorkingTree.dirty) {
      this.announce(
        `[ideas:start] source working tree has ${changedPaths.length} uncommitted path(s); ` +
        'they did not block the isolated start and will not be included',
      );
    }

    if (this.options.publishClaim) this.publishClaim();

    if (this.options.location === 'claim-only') {
      this.announce('[ideas:start] no filesystem worktree was created by the pipeline');
      this.announce(`[ideas:start] claim branch: ${branch}`);
      return;
    }

    this.worktreePath = path.resolve(REPO_ROOT, '..', `nomi-idea-${id}`);
    this.ideaPath = inProgressIdeaPath(this.worktreePath, this.idea);
  }

  prepareWorktree(): void {
    if (this.options.location === 'current' || this.options.location === 'claim-only') return;
    if (!this.branch || !this.worktreePath) throw new Error('claim-in-progress must run before prepare-worktree');
    try {
      checkoutClaimedWorktree(this.branch, this.worktreePath);
    } catch (error) {
      if (this.claimPublished) this.rollbackPublishedClaim(error);
      throw error;
    }
    this.announce(`[ideas:start] worktree: ${this.worktreePath}`);
  }

  result(): StartResult {
    if (!this.idea || !this.ideaRelativePath) throw new Error('ideas:start did not claim the idea');
    const handoff = this.options.location === 'current'
      ? undefined
      : this.buildHandoff();
    return {
      ideaId: this.idea.parsed.frontmatter.id,
      title: this.idea.parsed.frontmatter.title,
      location: this.options.location,
      ideaPath: this.ideaPath,
      ideaRelativePath: this.ideaRelativePath,
      branch: this.branch,
      worktreePath: this.worktreePath,
      handoff,
    };
  }

  private buildHandoff(): ImplementationHandoff {
    if (!this.idea || !this.branch || !this.claimCommit || !this.ideaRelativePath || !this.sourceWorkingTree) {
      throw new Error('ideas:start isolated handoff is incomplete');
    }
    const hasWorktree = this.options.location === 'worktree';
    const workspaceInstruction = hasWorktree
      ? `Continue in the existing Git worktree at ${this.worktreePath}.`
      : `Create an isolated Git worktree from branch ${this.branch} and continue there.`;
    return {
      kind: hasWorktree ? 'worktree' : 'claim-only',
      implementationMode: 'current-agent',
      sourceRepoRoot: REPO_ROOT,
      startingBranch: this.branch,
      claimCommit: this.claimCommit,
      claimPublished: this.claimPublished,
      ideaRelativePath: this.ideaRelativePath,
      worktreePath: this.worktreePath,
      title: `Idea: ${this.idea.parsed.frontmatter.title}`,
      prompt: [
        `Implement idea "${this.idea.parsed.frontmatter.id}" with the current interactive agent.`,
        workspaceInstruction,
        `The plan is already claimed at ${this.ideaRelativePath}; do not run ideas:start again.`,
        'Prepare the worktree using the project dependency installation and generation instructions before implementation.',
        'Follow AGENTS.md and README.md, satisfy the plan verification criteria, and preserve unrelated changes.',
        'Do not automatically commit, push, open a PR, or launch a CLI implementation agent.',
      ].join(' '),
      sourceWorkingTree: this.sourceWorkingTree,
    };
  }

  private publishClaim(): void {
    if (!this.branch || !this.claimCommit) throw new Error('claim must exist before it can be published');
    const ref = `refs/heads/${this.branch}`;
    const publish = runGit([
      'push',
      '-u',
      `--force-with-lease=${ref}:`,
      'origin',
      `${this.branch}:${ref}`,
    ], { cwd: REPO_ROOT, allowFail: true });
    if (!publish.ok) {
      const cleanup = runGit(
        ['update-ref', '-d', ref, this.claimCommit],
        { cwd: REPO_ROOT, allowFail: true },
      );
      const cleanupMessage = cleanup.ok ? '' : '; local claim cleanup also failed';
      throw new Error(
        `could not publish claim '${this.branch}' to origin: ${publish.stderr || publish.stdout}${cleanupMessage}`,
      );
    }
    this.claimPublished = true;
    this.announce(`[ideas:start] published claim: origin/${this.branch}`);
  }

  private rollbackPublishedClaim(cause: unknown): never {
    if (!this.branch || !this.claimCommit) throw cause;
    const ref = `refs/heads/${this.branch}`;
    const rollback = runGit([
      'push',
      `--force-with-lease=${ref}:${this.claimCommit}`,
      'origin',
      `:${ref}`,
    ], { cwd: REPO_ROOT, allowFail: true });
    if (!rollback.ok) {
      const causeMessage = cause instanceof Error ? cause.message : String(cause);
      throw new Error(
        `${causeMessage}; remote claim rollback failed for origin/${this.branch}: ${rollback.stderr || rollback.stdout}`,
        { cause },
      );
    }
    const localRollback = runGit(
      ['update-ref', '-d', ref, this.claimCommit],
      { cwd: REPO_ROOT, allowFail: true },
    );
    if (!localRollback.ok) {
      const causeMessage = cause instanceof Error ? cause.message : String(cause);
      throw new Error(
        `${causeMessage}; remote claim was removed but local claim cleanup failed for ${this.branch}`,
        { cause },
      );
    }
    runGit(
      ['config', '--remove-section', `branch.${this.branch}`],
      { cwd: REPO_ROOT, allowFail: true },
    );
    this.claimPublished = false;
    throw cause;
  }

  private announce(message: string): void {
    if (!this.options.json) this.emit(message);
  }
}

/** Shared isolated-workspace lifecycle for interactive start and CLI dispatch. */
export function createIdeaWorktree(
  ideaId: string,
  options: WorktreeLifecycleOptions = {},
): StartResult {
  const run = new StartRun({
    ideaId,
    location: 'worktree',
    json: false,
    publishClaim: options.publishClaim ?? false,
  }, options.emit);
  run.assertPlan();
  run.claimInProgress();
  run.prepareWorktree();
  return run.result();
}
