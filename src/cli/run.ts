/**
 * Auto-pipeline entry point.
 *
 *   npm run auto:run-once     # branch → agent → validate → commit on feature branch → push for review
 *   npm run auto:pick -- <id> # same but run a specific idea
 *   npm run ideas:list        # print the open queue
 *   npm run ideas:new         # create a new idea file from the CLI
 *
 * Add --dry-run to use the mock agent without git mutations.
 *
 * The runner NEVER commits or pushes to main/master. On success it pushes
 * a feature branch + opens a PR, then stops. The human reviews/merges the
 * PR and runs `npm run ideas:done -- <id>` to promote the idea to done/.
 * Failures retain the claim, workspace and implementation for recovery.
 *
 * The runner only ever processes ONE idea per invocation.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { isPipelineAgentId } from '../agentAdapter';
import type {
  AgentAdapter,
  CodeAgentId,
  PipelineAgentId,
} from '../agentAdapter';
import {
  hasUnstagedChanges,
  parseCommitSummary,
  runGit,
  type CommitSummary,
} from '../git/commit';
import { composePrompt } from '../composePrompt';
import { findForbiddenChanges } from '../fs/guardrails';
import {
  inspectIdeaClaims,
} from '../fs/claimIdea';
import {
  serializeIdea,
  type IdeaResult,
  type ParsedIdea,
} from '../schema/ideaSchema';
import type { RunLogger } from '../fs/logging';
import { listOpenIdeas } from '../fs/pickIdea';
import {
  IDEAS_DONE,
  IDEAS_FAILED,
  IDEAS_IN_PROGRESS,
  IDEAS_OPEN,
} from '../fs/paths';
import {
  resolveValidationCommand,
  runValidate,
  type ValidationStep,
} from '../code-ops/validateAndRepair';

/* -------------------------------------------------------------------------- */
/* CLI parsing                                                                */
/* -------------------------------------------------------------------------- */

export interface CliOptions {
  command: 'run' | 'list';
  dryRun: boolean;
  /**
   * Explicit `--agent <id>` from the CLI. If absent, the runner resolves the
   * agent from idea frontmatter → `ideas/.user-preferences.json` → `codex`.
   * So this field is *only* set when the user passed `--agent`; it is NOT
   * filled in with a default at parse time.
   *
   * (`--dry-run` flips this to `'mock'` because the mock adapter is the
   *  reason you passed --dry-run in the first place; we don't want prefs
   *  overriding that.)
   */
  agent?: PipelineAgentId;
  agentTimeoutMs: number;
  /** Model override forwarded to the agent CLI.
   *  - copilot: bare model id (e.g. `gpt-4.1`, `claude-sonnet-4-5`).
   *  - opencode: provider/model (e.g. `minimax-cn/MiniMax-M2.7`).
   *  Required for opencode; Codex and Copilot auto-select if omitted.
   */
  model?: string;
  /** Retained CLI alias. Non-dry dispatch always publishes its implementation PR. */
  push: boolean;
  /** When set, skip pickNextIdea and run this specific idea instead. */
  pickId?: string;
}

export function parseCli(argv: string[]): CliOptions {
  const opts: CliOptions = {
    command: 'run',
    dryRun: false,
    agent: undefined,
    agentTimeoutMs: 30 * 60 * 1000,
    push: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--list') opts.command = 'list';
    else if (arg === '--dry-run' || arg === '--dry') {
      opts.dryRun = true;
      // --dry-run forces mock, but the rest of the pipeline still treats
      // `opts.agent` as "explicit CLI override" — we set it here so the
      // effective-resolution block in commandRun can short-circuit.
      opts.agent = 'mock';
    } else if (arg === '--agent') {
      const next = argv[++i];
      if (!isPipelineAgentId(next)) {
        throw new Error(`Invalid --agent: ${next} (expected a registered agent identifier)`);
      }
      opts.agent = next;
    } else if (arg === '--timeout') {
      const next = Number(argv[++i]);
      if (!Number.isFinite(next) || next <= 0) throw new Error('--timeout expects positive ms');
      opts.agentTimeoutMs = next;
    } else if (arg === '--model') {
      opts.model = argv[++i];
    } else if (arg === '--push') {
      opts.push = true;
    } else if (arg === '--pick') {
      opts.pickId = argv[++i];
    } else if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function printHelp(): void {
  console.log(`Usage: idea-pipeline dispatch [options]

Commands:
  (default)        Pick one idea from ideas/open and run the full pipeline.
  --list           Print the open queue and exit.

Options:
  --dry-run        Mock agent, no git mutations; generated files are retained.
  --push           Accepted alias; non-dry dispatch always pushes and opens a PR.
  --agent <id>     Registered agent id, e.g. codex | claude-code | pi | copilot | opencode
                   Optional. When omitted, resolved from:
                     1. idea frontmatter \`agent:\`
                     2. ideas/.user-preferences.json \`defaultAgent\`
                     3. 'codex'
                   Pass --agent explicitly to override the above.
  --timeout <ms>   Per-attempt agent timeout. Default 1800000 (30 min).
  --model <name>   Optional. Resolution same as --agent (frontmatter > prefs).
                     codex:    model id accepted by the installed Codex CLI
                     copilot:  gpt-4.1, claude-sonnet-4-5
                     opencode: provider/model, e.g. minimax-cn/MiniMax-M2.7
                   Opencode requires a model; Codex and Copilot auto-select if omitted.
  --pick <id>      Run a specific idea by its id or filename slug, instead of picking the next in queue.
`);
}

/* -------------------------------------------------------------------------- */
/* Commands                                                                   */
/* -------------------------------------------------------------------------- */

export function commandList(json = false): void {
  const ideas = listOpenIdeas();
  const claims = inspectIdeaClaims(ideas);
  if (json) {
    console.log(JSON.stringify(ideas.map((idea) => ({
      ...idea.parsed.frontmatter,
      claim: claims.get(idea.parsed.frontmatter.id)?.claimed
        ? claims.get(idea.parsed.frontmatter.id)
        : null,
    })), null, 2));
    return;
  }
  if (ideas.length === 0) {
    console.log('(no open ideas)');
    return;
  }
  console.log(`Open ideas (${ideas.length}):`);
  for (const idea of ideas) {
    const fm = idea.parsed.frontmatter;
    const labels = (fm.labels ?? []).join(',') || '-';
    const type = fm.type ?? 'plan';
    const claim = claims.get(fm.id);
    const status = claim?.claimed ? `[CLAIMED ${claim.branch}]` : '[OPEN]';
    console.log(`  [${type.toUpperCase()}][P${fm.priority ?? 2}]${status} ${fm.id}  · ${fm.title}  · labels=${labels}`);
  }
}

/* -------------------------------------------------------------------------- */
/* Pipeline                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Resolve a code-agent id to its concrete adapter implementation.
 * Exported so other scripts (e.g. `elevate.ts`) can route the refine step
 * through the same adapter the runner would use for execution — keeping
 * the agent resolution chain single-sourced.
 */
export { getAgent } from '../adapters/resolve';

/**
 * Pure resolution chain for which code agent runs this idea.
 * Exported so tests can hit the precedence rules without spawning anything.
 *
 * Order: CLI explicit > idea frontmatter > per-user prefs > 'codex'.
 * `cliAgent` being `'mock'` is treated as a hard override (it short-circuits
 * the chain — `--dry-run` uses this).
 */
export function resolveAgent(input: {
  cliAgent: PipelineAgentId | undefined;
  frontmatterAgent: CodeAgentId | undefined;
  prefsAgent: CodeAgentId | undefined;
}): PipelineAgentId {
  if (input.cliAgent === 'mock') return 'mock';
  const configured = process.env.NOMI_IDEA_PIPELINE_DEFAULT_AGENT;
  const agent = input.cliAgent ?? input.frontmatterAgent ?? input.prefsAgent ?? configured ?? 'codex';
  if (!isPipelineAgentId(agent)) throw new Error(`Invalid agent identifier: ${String(agent)}`);
  return agent;
}

/** Same chain, for the model string. */
export function resolveModel(input: {
  cliModel: string | undefined;
  frontmatterModel: string | undefined;
  prefsModel: string | undefined;
}): string | undefined {
  return input.cliModel ?? input.frontmatterModel ?? input.prefsModel;
}

/**
 * Inputs needed to resolve agent + model via the standard chain.
 * Other scripts pass a struct with whatever fields are in scope:
 *   - `cliAgent` / `cliModel` come from explicit `--agent` / `--model` flags.
 *   - `frontmatterAgent` / `frontmatterModel` come from the idea's frontmatter.
 *   - `prefsAgent` / `prefsModel` come from `ideas/.user-preferences.json`.
 */
export interface ResolveRefineContext {
  cliAgent?: CodeAgentId;
  cliModel?: string;
  frontmatterAgent?: CodeAgentId;
  frontmatterModel?: string;
  prefsAgent?: CodeAgentId;
  prefsModel?: string;
}

export interface PipelineExit {
  code: number;
  message: string;
  phase?: string;
  delivery?: 'pending' | 'implemented' | 'committed' | 'pushed' | 'awaiting-review';
  worktreePath?: string;
  branch?: string;
  head?: string;
  pr?: string;
  receipt?: string;
}



/**
 * Install dependencies and regenerate assets inside a freshly created worktree.
 * Uses --prefer-offline to reuse the npm cache from the host machine.
 */
export function setupWorktree(worktreePath: string, log: RunLogger): void {
  const IS_WINDOWS = process.platform === 'win32';
  const npm = IS_WINDOWS ? 'npm.cmd' : 'npm';
  log.log('[worktree] npm install --prefer-offline');
  const install = spawnSync(npm, ['install', '--prefer-offline'], {
    cwd: worktreePath,
    stdio: 'inherit',
    shell: IS_WINDOWS,
  });
  if ((install.status ?? 1) !== 0) {
    throw new Error(`npm install failed in worktree (exit ${install.status ?? 'null'})`);
  }

  const manifest = JSON.parse(fs.readFileSync(path.join(worktreePath, 'package.json'), 'utf8')) as { scripts?: Record<string, string> };
  const setupScript = process.env.NOMI_IDEA_PIPELINE_SETUP_SCRIPT ?? (manifest.scripts?.gen ? 'gen' : undefined);
  if (!setupScript) return;
  log.log('[worktree] npm run ' + setupScript);
  const gen = spawnSync(npm, ['run', setupScript], {
    cwd: worktreePath,
    stdio: 'inherit',
    shell: IS_WINDOWS,
  });
  if ((gen.status ?? 1) !== 0) {
    throw new Error(`worktree setup script failed (exit ${gen.status ?? 'null'})`);
  }
}

export interface AgentAttemptOutcome {
  ok: boolean;
  validation: ValidationStep | null;
  agentSummary: string;
}

export async function runAgentAttempt(args: {
  adapter: AgentAdapter;
  idea: ParsedIdea;
  attempt: number;
  previousFailure: ValidationStep | null;
  log: RunLogger;
  timeoutMs: number;
  signal: AbortSignal;
  /** Working directory for the agent — the worktree path (or REPO_ROOT in dry-run). */
  repoRoot: string;
  model?: string;
}): Promise<AgentAttemptOutcome> {
  const prompt = composePrompt({
    idea: args.idea,
    attempt: args.attempt,
    previousFailure: args.previousFailure,
  });

  args.log.log(`[attempt ${args.attempt}] invoking agent (${args.adapter.id})`);
  const agentResult = await args.adapter.run({
    stage: 'dispatch',
    prompt,
    repoRoot: args.repoRoot,
    timeoutMs: args.timeoutMs,
    attempt: args.attempt,
    log: args.log.log,
    signal: args.signal,
    model: args.model,
  });
  args.log.log(`[attempt ${args.attempt}] agent: ${agentResult.summary} (${agentResult.durationMs}ms)`);

  if (!agentResult.ok) {
    return { ok: false, validation: null, agentSummary: agentResult.summary };
  }

  const forbidden = findForbiddenChanges(args.repoRoot);
  if (forbidden.length > 0) {
    args.log.log(`[attempt ${args.attempt}] FORBIDDEN paths touched; retaining edits for repair: ${forbidden.join(', ')}`);
    return {
      ok: false,
      validation: {
        name: 'validate',
        command: 'pipeline forbidden-path guardrail',
        ok: false,
        exitCode: null,
        durationMs: 0,
        output: `Agent modified forbidden paths. All changes are retained for repair.\nDisallowed: ${forbidden.join(', ')}\nDo not touch these on the next attempt.`,
      },
      agentSummary: 'forbidden-paths',
    };
  }

  return { ok: true, validation: null, agentSummary: agentResult.summary };
}

export async function validateAttempt(args: {
  attempt: number;
  log: RunLogger;
  repoRoot: string;
}): Promise<ValidationStep | null> {
  const command = resolveValidationCommand();
  args.log.log(`[attempt ${args.attempt}] running ${command}`);
  const validation = await runValidate({ cwd: args.repoRoot, runLint: false });
  if (validation.ok) {
    args.log.log(`[attempt ${args.attempt}] changed-workspace tests OK`);
    return null;
  }
  args.log.log(`[attempt ${args.attempt}] changed-workspace tests FAILED`);
  return validation.firstFailure;
}

export function readCommitSummary(cwd: string): CommitSummary | null {
  const file = path.join(cwd, '.commit-summary.md');
  if (!fs.existsSync(file)) return null;
  const raw = fs.readFileSync(file, 'utf8');
  return parseCommitSummary(raw);
}

export function deleteCommitSummary(cwd: string): void {
  const file = path.join(cwd, '.commit-summary.md');
  if (fs.existsSync(file)) fs.unlinkSync(file);
}

export function commitChanges(message: string, cwd: string, log: RunLogger): boolean {
  if (!hasUnstagedChanges(cwd)) {
    log.log('[commit] no changes to commit');
    return false;
  }
  runGit(['add', '-A'], { cwd });
  runGit(['commit', '-m', message], { cwd });
  log.log(`[commit] ${message.split('\n')[0]}`);
  return true;
}

/**
 * Move the idea file to done/ or failed/ using filesystem operations only —
 * no git commit. For the 'done' state this runs on the feature branch and the
 * move will be included in the feature-branch commit by `commitChanges`.
 * For the 'failed' state this runs on the original branch as an uncommitted
 * file change the user can inspect and decide what to do with.
 */
export function archiveIdeaFs(args: {
  idea: ParsedIdea;
  openPath: string;
  /** Root directory in which ideas/done/ and ideas/failed/ should be resolved. */
  cwd: string;
  state: 'done' | 'failed';
  payload: IdeaResult | { failure: NonNullable<ParsedIdea['frontmatter']['failure']> };
  log: RunLogger;
}): { conflicted: true; message: string } | undefined {
  const fileName = path.basename(args.openPath);
  const ideasRoot = path.join(args.cwd, 'ideas');
  let targetPath: string;
  if (args.state === 'done') {
    // Keep everything in ideas/in-progress/<id>/ until the user explicitly
    // promotes the idea with `npm run ideas:done -- <id>` after PR merge.
    // The staging directory was pre-created by commandRun and the agent has
    // already written its e2e spec there — we just place the updated idea
    // file alongside those artifacts.
    const stagingDir = path.join(ideasRoot, 'in-progress', args.idea.frontmatter.id);
    fs.mkdirSync(stagingDir, { recursive: true }); // no-op if already exists
    targetPath = path.join(stagingDir, fileName);
  } else {
    const failedDir = path.join(ideasRoot, 'failed');
    fs.mkdirSync(failedDir, { recursive: true });
    targetPath = path.join(failedDir, fileName);
  }

  const updated: ParsedIdea = {
    frontmatter: { ...args.idea.frontmatter },
    body: args.idea.body,
  };
  if ('failure' in args.payload) {
    updated.frontmatter.failure = args.payload.failure;
  } else {
    updated.frontmatter.result = args.payload;
  }
  // Write updated frontmatter to the target path, then remove the source copy.
  fs.writeFileSync(targetPath, serializeIdea(updated), 'utf8');
  if (path.resolve(args.openPath) !== path.resolve(targetPath)) {
    try { fs.unlinkSync(args.openPath); } catch { /* already gone */ }
  }
  args.log.log(`[archive] moved to ${path.relative(args.cwd, targetPath)} (uncommitted)`);
  return undefined;
}

export async function commandRun(opts: CliOptions): Promise<PipelineExit> {
  const { DispatchRun } = await import('./dispatchRun');
  const run = new DispatchRun(opts);
  try {
    await run.assertPlan();
    await run.prepareWorktree();
    await run.executeAgent();
    await run.validateAndRepair();
    return await run.commitPushPr();
  } catch (error) {
    return run.abort(error);
  }
}

/* -------------------------------------------------------------------------- */
/* Entry                                                                      */
/* -------------------------------------------------------------------------- */

async function main(): Promise<void> {
  ensureFolders();
  const opts = parseCli(process.argv.slice(2));
  if (opts.command === 'list') {
    commandList();
    return;
  }
  const result = await commandRun(opts);
  if (result.code !== 0) {
    console.error(`auto-pipeline: ${result.message}`);
  } else {
    console.log(`auto-pipeline: ${result.message}`);
  }
  process.exit(result.code);
}

export function ensureFolders(): void {
  for (const dir of [IDEAS_OPEN, IDEAS_IN_PROGRESS, IDEAS_DONE, IDEAS_FAILED]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

if (typeof module !== 'undefined' && typeof require !== 'undefined' && require.main === module) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.stack ?? err.message : err);
    process.exit(1);
  });
}
