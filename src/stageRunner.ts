import fs from 'node:fs';
import path from 'node:path';

import { executeWorkflow, loadWorkflow, type NodeHandler } from '@nomi-ai/workflow';

import { authorIdea } from './cli/newIdea';
import { elevateSparkToPlan } from './cli/elevate';
import { DispatchRun, type DispatchDependencies } from './cli/dispatchRun';
import { parseCli, type PipelineExit } from './cli/run';
import { runDoneCli, type DoneDependencies } from './cli/ideaDone';
import { parseStartOptions, StartRun, type ImplementationHandoff, type StartLocation } from './cli/startIdea';
import { findAnyIdeaById } from './fs/pickIdea';
import { REPO_ROOT } from './fs/paths';
import { parseIdea } from './schema/ideaSchema';
import { isPipelineAgentId, type PipelineAgentId } from './agentAdapter';

export type StageName = 'author' | 'elevate' | 'start' | 'dispatch' | 'done';

export interface StageContext extends Record<string, unknown> {
  argv: string[];
  ideaId?: string;
  title?: string;
  startLocation?: StartLocation;
  ideaPath?: string;
  ideaRelativePath?: string;
  branch?: string;
  worktreePath?: string;
  handoff?: ImplementationHandoff;
  exitCode?: number;
  exitMessage?: string;
  delivery?: PipelineExit;
  dispatchRun?: DispatchRun;
  startRun?: StartRun;
}

const workflowDir = path.join(__dirname, 'workflows');

function optionValue(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

function agentOption(argv: string[]): PipelineAgentId | undefined {
  if (!argv.includes('--agent')) return undefined;
  const value = optionValue(argv, '--agent');
  if (!isPipelineAgentId(value)) throw new Error('--agent requires a valid agent identifier');
  return value;
}

function positional(argv: string[]): string | undefined {
  const flagsWithValues = new Set([
    '--agent', '--model', '--timeout', '--pick', '--refine-model', '--execute-model', '--id',
  ]);
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index]!;
    if (flagsWithValues.has(value)) {
      index++;
      continue;
    }
    if (!value.startsWith('--')) return value;
  }
  return undefined;
}

function textArguments(argv: string[]): string {
  const flagsWithValues = new Set(['--agent', '--model', '--timeout']);
  const values: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index]!;
    if (flagsWithValues.has(value)) {
      index++;
      continue;
    }
    if (!value.startsWith('--')) values.push(value);
  }
  return values.join(' ');
}

function resolveIdeaPath(argv: string[]): string {
  const value = positional(argv);
  if (!value) throw new Error('idea id or path is required');
  if (path.isAbsolute(value)) return value;
  const direct = path.resolve(REPO_ROOT, value);
  if (fs.existsSync(direct)) return direct;
  const match = findAnyIdeaById(value);
  if (!match) throw new Error(`idea "${value}" not found in ideas/open/`);
  return match.filePath;
}

export interface StageDependencies { dispatch?: Partial<DispatchDependencies>; done?: Partial<DoneDependencies> }

function codeOpsFor(stage: StageName, dependencies: StageDependencies): Record<string, NodeHandler<StageContext, never>> {
  const codeOps: Record<string, NodeHandler<StageContext, never>> = {};
  if (stage === 'author') {
    codeOps.author = async ({ ctx }) => ({
      ideaPath: await authorIdea(textArguments(ctx.argv), {
        agent: agentOption(ctx.argv),
        model: optionValue(ctx.argv, '--model'),
        timeoutMs: Number(optionValue(ctx.argv, '--timeout')) || undefined,
      }),
    });
    codeOps.writeIdea = async ({ ctx }) => {
      if (!ctx.ideaPath || !fs.existsSync(ctx.ideaPath)) throw new Error('author did not write an idea');
      const idea = parseIdea(fs.readFileSync(ctx.ideaPath, 'utf8'));
      if (idea.frontmatter.type !== 'spark') throw new Error('ideas:new must create type: spark');
      return { ideaId: idea.frontmatter.id };
    };
  } else if (stage === 'elevate') {
    codeOps.assertSpark = async ({ ctx }) => {
      const ideaPath = resolveIdeaPath(ctx.argv);
      const idea = parseIdea(fs.readFileSync(ideaPath, 'utf8'));
      if (idea.frontmatter.type !== 'spark') throw new Error(`idea "${idea.frontmatter.id}" is not a spark`);
      return { ideaPath, ideaId: idea.frontmatter.id };
    };
    codeOps.refine = async ({ ctx }) => {
      await elevateSparkToPlan(ctx.ideaPath!, {
        refineModel: optionValue(ctx.argv, '--refine-model'),
        executeModel: optionValue(ctx.argv, '--execute-model'),
        cliAgent: agentOption(ctx.argv),
      });
      return {};
    };
    codeOps.writeBack = async ({ ctx }) => {
      const idea = parseIdea(fs.readFileSync(ctx.ideaPath!, 'utf8'));
      if (idea.frontmatter.type !== 'plan') throw new Error('elevation did not produce a plan');
      return {};
    };
  } else if (stage === 'start') {
    codeOps.assertPlan = async ({ ctx }) => {
      ctx.startRun!.assertPlan();
      return {};
    };
    codeOps.claimInProgress = async ({ ctx }) => {
      ctx.startRun!.claimInProgress();
      return {};
    };
    codeOps.prepareWorktree = async ({ ctx }) => {
      ctx.startRun!.prepareWorktree();
      const result = ctx.startRun!.result();
      return { ...result, startLocation: result.location };
    };
  } else if (stage === 'dispatch') {
    codeOps.assertPlan = async ({ ctx }) => {
      await ctx.dispatchRun!.assertPlan();
      return { ideaId: ctx.dispatchRun!.ideaId };
    };
    codeOps.prepareWorktree = async ({ ctx }) => {
      await ctx.dispatchRun!.prepareWorktree();
      return {};
    };
    codeOps.executeAgent = async ({ ctx }) => {
      await ctx.dispatchRun!.executeAgent();
      return {};
    };
    codeOps.validateAndRepair = async ({ ctx }) => {
      await ctx.dispatchRun!.validateAndRepair();
      return {};
    };
    codeOps.commitPushPr = async ({ ctx }) => {
      const result = await ctx.dispatchRun!.commitPushPr();
      return { exitCode: result.code, exitMessage: result.message, delivery: result };
    };
  } else {
    codeOps.assertPrReady = async ({ ctx }) => {
      const ideaId = optionValue(ctx.argv, '--id') ?? positional(ctx.argv);
      if (!ideaId) throw new Error('ideas:done requires an idea id');
      return { ideaId };
    };
    // Calling done is the external approval boundary; this node does not claim
    // that an automated or human review was performed by the workflow.
    codeOps.review = async () => ({});
    codeOps.promoteDone = async ({ ctx }) => {
      const result = await runDoneCli(ctx.argv, dependencies.done);
      return { exitCode: result.code, exitMessage: result.message };
    };
  }
  return codeOps;
}

export async function runStage(stage: StageName, argv: string[], dependencies: StageDependencies = {}): Promise<StageContext> {
  const file = path.join(workflowDir, `idea-pipeline.${stage}.workflow.yaml`);
  const workflow = loadWorkflow<StageContext, never>(fs.readFileSync(file, 'utf8'), {
    codeOps: codeOpsFor(stage, dependencies),
  });
  const initialCtx: StageContext = {
    argv,
    dispatchRun: stage === 'dispatch' ? new DispatchRun(parseCli(argv), dependencies.dispatch) : undefined,
    startRun: stage === 'start' ? new StartRun(parseStartOptions(argv)) : undefined,
  };
  try {
    return await executeWorkflow({ workflow, initialCtx, emit: () => {} });
  } catch (error) {
    if (initialCtx.dispatchRun) {
      const result = await initialCtx.dispatchRun.abort(error);
      return { ...initialCtx, exitCode: result.code, exitMessage: result.message, delivery: result };
    }
    throw error;
  }
}
