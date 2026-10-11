import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import type { AgentAdapter } from '../agentAdapter';
import { refineIdeaBody } from '../code-ops/refineIdea';
import type { ValidationStep } from '../code-ops/validateAndRepair';
import { inProgressIdeaPath } from '../fs/claimIdea';
import { openRunLogger, type RunLogger } from '../fs/logging';
import { findAnyIdeaById, findIdeaById, pickNextIdea, type OpenIdea } from '../fs/pickIdea';
import { REPO_ROOT } from '../fs/paths';
import { assertSafeOrigin, formatCommitMessage, runGit } from '../git/commit';
import { effectiveMaxAttempts, type IdeaResult, type ParsedIdea } from '../schema/ideaSchema';
import { loadUserPreferences, type UserPreferences } from '../userPrefs';
import { createIdeaWorktree } from './startIdea';
import {
  archiveIdeaFs, commitChanges, deleteCommitSummary, getAgent, readCommitSummary,
  resolveAgent, resolveModel, runAgentAttempt, setupWorktree, validateAttempt,
  type CliOptions, type PipelineExit,
} from './run';

/** Query before creation so a previous successful request can be reconciled. */
async function ensurePullRequest(branch: string, base: string, title: string, body: string, cwd: string): Promise<string> {
  const gh = (args: string[]) => new Promise<string>((resolve, reject) => {
    execFile('gh', args, { cwd, encoding: 'utf8', maxBuffer: 1024 * 1024, timeout: 60_000, windowsHide: true },
      (error, stdout, stderr) => error ? reject(new Error(stderr.trim() || error.message, { cause: error })) : resolve(stdout.trim()));
  });
  const existing = JSON.parse(await gh(['pr', 'list', '--head', branch, '--base', base, '--state', 'open', '--json', 'url', '--limit', '2'])) as { url: string }[];
  if (!Array.isArray(existing) || existing.length > 1) throw new Error('Ambiguous pull request for implementation branch');
  if (existing[0]?.url) {
    if (!/^https:\/\//.test(existing[0].url)) throw new Error('GitHub returned an invalid pull request URL');
    return existing[0].url;
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-pr-body-'));
  try {
    const file = path.join(directory, 'body.md');
    fs.writeFileSync(file, body);
    const url = await gh(['pr', 'create', '--base', base, '--head', branch, '--title', title, '--body-file', file]);
    if (!/^https:\/\//.test(url)) throw new Error('GitHub did not return a pull request URL');
    return url;
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

/** Injectable effect boundary. Defaults perform the real lifecycle; tests provide local fakes. */
export interface DispatchDependencies {
  git: typeof runGit;
  createWorktree: typeof createIdeaWorktree;
  setupWorktree: typeof setupWorktree;
  agent: typeof getAgent;
  runAgent: typeof runAgentAttempt;
  validate: typeof validateAttempt;
  refine: typeof refineIdeaBody;
  commit: typeof commitChanges;
  ensurePullRequest: typeof ensurePullRequest;
  baseBranch: string;
}

const defaults: DispatchDependencies = {
  git: runGit, createWorktree: createIdeaWorktree, setupWorktree, agent: getAgent,
  runAgent: runAgentAttempt, validate: validateAttempt, refine: refineIdeaBody,
  commit: commitChanges, ensurePullRequest,
  baseBranch: process.env.NOMI_IDEA_PIPELINE_BASE_BRANCH ?? 'master',
};

/** Each phase preserves its workspace on failure; cleanup belongs to finalization. */
export class DispatchRun {
  private idea: OpenIdea | null = null;
  private log: RunLogger | null = null;
  private readonly startedAt = new Date();
  private readonly abortController = new AbortController();
  private worktreePath: string | null = null;
  private activeIdea: ParsedIdea | null = null;
  private adapter: AgentAdapter | null = null;
  private effectiveModel: string | undefined;
  private maxAttempts = 0;
  private attempts = 0;
  private lastFailure: ValidationStep | null = null;
  private lastAgentSucceeded = false;
  private success = false;
  private terminal: PipelineExit | null = null;
  private finalized = false;
  private phase = 'select';
  private delivery: NonNullable<PipelineExit['delivery']> = 'pending';
  private head: string | undefined;
  private pr: string | undefined;
  private readonly deps: DispatchDependencies;
  private readonly onSigint = () => {
    this.log?.log('[runner] cancellation requested; preserving workspace');
    this.abortController.abort();
  };

  constructor(private readonly opts: CliOptions, dependencies: Partial<DispatchDependencies> = {}) {
    this.deps = { ...defaults, ...dependencies };
  }

  get ideaId(): string | undefined { return this.idea?.parsed.frontmatter.id; }

  async assertPlan(): Promise<void> {
    if (this.idea || this.terminal) return;
    const idea = this.opts.pickId ? findIdeaById(this.opts.pickId) : pickNextIdea();
    if (!idea) {
      this.terminal = !this.opts.pickId ? { code: 0, message: 'no open ideas; nothing to do' }
        : { code: 1, message: findAnyIdeaById(this.opts.pickId)?.parsed.frontmatter.type === 'spark'
          ? `idea "${this.opts.pickId}" is still a spark; run ideas:elevate first`
          : `idea "${this.opts.pickId}" not found in ideas/open/` };
      return;
    }
    this.idea = idea;
    this.activeIdea = idea.parsed;
    this.log = openRunLogger(idea.parsed.frontmatter.id);
    process.once('SIGINT', this.onSigint);
    let prefs: UserPreferences = {};
    try { prefs = loadUserPreferences(); } catch (error) { this.log.log(`[runner] preferences unavailable: ${String(error)}`); }
    const fm = idea.parsed.frontmatter;
    const agent = resolveAgent({ cliAgent: this.opts.dryRun ? 'mock' : this.opts.agent, frontmatterAgent: fm.agent, prefsAgent: prefs.defaultAgent });
    this.effectiveModel = resolveModel({ cliModel: this.opts.model, frontmatterModel: fm.model, prefsModel: prefs.defaultModel });
    this.adapter = this.deps.agent(agent);
    this.maxAttempts = effectiveMaxAttempts(fm);
    this.log.log(`[runner] idea=${fm.id} agent=${agent} model=${this.effectiveModel ?? 'default'}`);
    if (agent === 'opencode' && !this.effectiveModel) this.terminal = { code: 1, message: 'opencode requires an explicit model' };
  }

  async prepareWorktree(): Promise<void> {
    if (this.terminal || this.opts.dryRun) return;
    this.phase = 'prepare';
    const { idea, log } = this.requireReady();
    assertSafeOrigin(REPO_ROOT, this.deps.git);
    const started = this.deps.createWorktree(idea.parsed.frontmatter.id, { publishClaim: true, emit: log.log });
    if (!started.worktreePath) throw new Error('workspace lifecycle did not return a worktree path');
    this.worktreePath = started.worktreePath;
    this.deps.setupWorktree(started.worktreePath, log);
    fs.mkdirSync(path.dirname(inProgressIdeaPath(started.worktreePath, idea)), { recursive: true });
  }

  async executeAgent(): Promise<void> {
    if (this.terminal) return;
    this.phase = 'implement';
    const { idea, log } = this.requireReady();
    if (idea.parsed.frontmatter.refine_model) {
      const refined = await this.deps.refine({
        adapter: this.adapter!, idea: idea.parsed, refineModel: idea.parsed.frontmatter.refine_model,
        timeoutMs: this.opts.agentTimeoutMs, signal: this.abortController.signal, log, repoRoot: this.workDir(),
      });
      if (refined.wasRefined) this.activeIdea = { ...idea.parsed, body: refined.refinedBody };
    }
    await this.invokeAgent();
  }

  async validateAndRepair(): Promise<void> {
    if (this.terminal) return;
    this.phase = 'validate';
    const { log } = this.requireReady();
    while (!this.abortController.signal.aborted) {
      if (this.lastAgentSucceeded && !this.lastFailure) {
        this.lastFailure = await this.deps.validate({ attempt: this.attempts, log, repoRoot: this.workDir() });
        this.success = this.lastFailure === null;
      }
      if (this.success || this.attempts >= this.maxAttempts) break;
      await this.invokeAgent();
    }
    if (this.success) this.delivery = 'implemented';
  }

  async commitPushPr(): Promise<PipelineExit> {
    if (this.finalized) return this.terminal!;
    if (this.terminal) return this.finalize(this.terminal);
    const { idea, log } = this.requireReady();
    const fm = idea.parsed.frontmatter;
    const branch = `auto/idea-${fm.id}`;
    const cwd = this.workDir();
    if (!this.success || this.abortController.signal.aborted) {
      return this.finalize({ code: this.abortController.signal.aborted ? 130 : 2,
        message: this.abortController.signal.aborted ? 'dispatch cancelled; workspace retained'
          : `${this.lastFailure ? 'validation' : 'agent'} failed after ${this.attempts} attempts; workspace retained` });
    }
    const summary = readCommitSummary(cwd) ?? { prefix: 'chore', title: fm.title, bullets: ['Implement the idea and validate the affected behavior'] };
    const message = formatCommitMessage(summary);
    if (this.opts.dryRun) return this.finalize({ code: 0, message: `dry-run implementation verified for ${fm.id}; no delivery performed` });
    if (fs.existsSync(path.join(cwd, '.commit-summary.md'))) {
      const directory = path.join(this.deps.git(['rev-parse', '--absolute-git-dir'], { cwd }).stdout, 'nomi-pipeline');
      fs.mkdirSync(directory, { recursive: true });
      fs.copyFileSync(path.join(cwd, '.commit-summary.md'), path.join(directory, `commit-summary-${Date.now()}.md`));
      deleteCommitSummary(cwd);
    }
    const result: IdeaResult = {
      status: 'implemented', branch, pr: null, attempts: this.attempts,
      durationMs: Date.now() - this.startedAt.getTime(), startedAt: this.startedAt.toISOString(), finishedAt: new Date().toISOString(),
    };
    archiveIdeaFs({ idea: this.activeIdea!, openPath: inProgressIdeaPath(cwd, idea), cwd, state: 'done', payload: result, log });
    this.phase = 'commit';
    this.deps.commit(message, cwd, log);
    this.head = this.deps.git(['rev-parse', 'HEAD'], { cwd }).stdout;
    this.delivery = 'committed';
    this.phase = 'push';
    assertSafeOrigin(cwd, this.deps.git);
    const pushed = this.deps.git(['push', 'origin', `HEAD:refs/heads/${branch}`], { cwd, allowFail: true });
    if (!pushed.ok) return this.finalize({ code: 3, message: `implementation committed; push failed: ${pushed.stderr || pushed.stdout}` });
    this.delivery = 'pushed';
    if (this.abortController.signal.aborted) return this.finalize({ code: 130, message: 'cancelled after push; implementation and branch retained' });
    this.phase = 'pull-request';
    try {
      this.pr = await this.deps.ensurePullRequest(branch, this.deps.baseBranch, fm.title, [
        `Implements idea \`${fm.id}\`.`, '', 'Implementation and affected tests are complete.',
        `After review, finalize with \`npm run ideas:done -- ${fm.id}\`.`,
      ].join('\n'), cwd);
    } catch (error) {
      return this.finalize({ code: 4, message: `implementation pushed; pull request delivery failed: ${error instanceof Error ? error.message : String(error)}` });
    }
    this.delivery = 'awaiting-review';
    this.phase = 'delivered';
    if (this.abortController.signal.aborted) return this.finalize({ code: 130, message: `cancelled after pull request delivery; reconcile ${this.pr}` });
    return this.finalize({ code: 0, message: `implementation delivered for review: ${this.pr}` });
  }

  async abort(error: unknown): Promise<PipelineExit> {
    if (this.finalized) return this.terminal!;
    return this.finalize({ code: this.abortController.signal.aborted ? 130 : 1,
      message: `${this.phase} failed: ${error instanceof Error ? error.message : String(error)}; workspace retained` });
  }

  private requireReady(): { idea: OpenIdea; log: RunLogger } {
    if (!this.idea || !this.log || !this.adapter || !this.activeIdea) throw new Error('dispatch assertPlan must complete before later phases');
    return { idea: this.idea, log: this.log };
  }
  private workDir(): string { return this.worktreePath ?? REPO_ROOT; }
  private async invokeAgent(): Promise<void> {
    const { log } = this.requireReady();
    const outcome = await this.deps.runAgent({ adapter: this.adapter!, idea: this.activeIdea!, attempt: ++this.attempts,
      previousFailure: this.lastFailure, log, timeoutMs: this.opts.agentTimeoutMs, signal: this.abortController.signal,
      repoRoot: this.workDir(), model: this.effectiveModel });
    this.lastAgentSucceeded = outcome.ok;
    this.lastFailure = outcome.validation;
  }

  private async finalize(result: PipelineExit): Promise<PipelineExit> {
    if (this.finalized) return this.terminal!;
    this.finalized = true;
    process.removeListener('SIGINT', this.onSigint);
    const outcome: PipelineExit = { ...result, phase: this.phase, delivery: this.delivery,
      ...(this.ideaId ? { branch: `auto/idea-${this.ideaId}` } : {}),
      ...(this.worktreePath ? { worktreePath: this.worktreePath } : {}),
      ...(this.head ? { head: this.head } : {}), ...(this.pr ? { pr: this.pr } : {}) };
    if (this.worktreePath) {
      try {
        const gitDir = this.deps.git(['rev-parse', '--absolute-git-dir'], { cwd: this.worktreePath }).stdout;
        const directory = path.join(gitDir, 'nomi-pipeline');
        fs.mkdirSync(directory, { recursive: true });
        const file = path.join(directory, 'dispatch.json');
        const temporary = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(temporary, JSON.stringify({ formatVersion: 1, ideaId: this.ideaId, ...outcome }, null, 2));
        fs.renameSync(temporary, file);
        outcome.receipt = file;
      } catch (error) {
        outcome.code ||= 1;
        outcome.message += `; could not save delivery receipt: ${String(error)}`;
      }
      this.log?.log(`[worktree] retained ${this.worktreePath}; branch ${outcome.branch}`);
    }
    this.log?.log(`[runner] ${outcome.message}`);
    await this.log?.close();
    this.terminal = outcome;
    return outcome;
  }
}
