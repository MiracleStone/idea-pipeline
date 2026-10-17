import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson, contentHash, executeWorkflowPlan, parseWorkflowDefinition, planWorkflow, validateData, verifyWorkflowPlan, WorkflowRegistry,
  WorkflowConflictError, type JsonObject, type JsonValue, type WorkflowCapability, type WorkflowPlan, type WorkflowPlanner, type WorkflowRunEvent, type WorkflowRunRecord } from '@nomi-ai/workflow';
import { FileWorkflowStore } from '@nomi-ai/workflow/node';
import type { AgentAdapter } from '../agentAdapter';
import { getLocalAgent } from '../adapters/local';
import { createCentralScheduler, type CentralScheduler } from '../coordination/centralScheduler';
import { createAgentWorkflowPlanner } from '../workflowPlanner';
import { captureWorkspace } from '../remote/workspace';
import { createCoordinatedAgentCapability } from './agentCapability';
import { parseGoalConfiguration, type GoalConfiguration } from './configuration';
import { validateGoalWorkflow } from './validateGoalWorkflow';
import { createGoalPlanningOutput } from '../observability/goalPlanningOutput';
import { createWorkflowReview, readWorkflowReview, compileReviewedGoalWorkflow, waitForWorkflowApproval, claimWorkflowExecution, finishWorkflowReview, type WorkflowReview } from './workflowReview';
import { loadReusableWorkflows, compileReusableWorkflow, reviewReusableWorkflow, type ReusableWorkflowSource } from './reuseWorkflow';

export interface RunGoalOptions {
  goal: string;
  configuration: GoalConfiguration;
  storeRoot: string;
  runId: string;
  planOnly?: boolean;
  resume?: boolean;
  workflowNeedApproval?: boolean;
  reuseWorkflowFiles?: string[];
  /** Called with a validated source before any worker session is opened. */
  onWorkflowReady?: (context: { review: WorkflowReview; compile: (yaml: string) => Promise<WorkflowPlan> }) => void | Promise<void>;
  signal?: AbortSignal;
  onEvent?: (event: WorkflowRunEvent) => void;
  /** Trusted fixture/integration hooks, never taken from generated YAML. */
  planner?: WorkflowPlanner;
  /** Optional agent-backed retrospective; CLI reuse supplies the configured planning agent. */
  reviewPlanner?: WorkflowPlanner;
  adapterFor?: (id: string) => AgentAdapter;
}
export interface GoalResult { plan: WorkflowPlan; yamlFile: string; rationaleFile: string; run?: WorkflowRunRecord; review?: WorkflowReview; retrospectiveFile?: string }

function assets(): {skillFile: string; clientFile: string} {
  // Bundles copy resources next to index.js; source tests resolve the sibling directory.
  const root = fs.existsSync(path.join(__dirname, 'skills')) ? __dirname : path.resolve(__dirname, '..');
  const folder = path.join(root, 'skills', 'agent-coordination');
  return { skillFile: path.join(folder, 'SKILL.md'), clientFile: path.join(folder, 'scripts', 'client.cjs') };
}
function capabilities(configuration: GoalConfiguration, scheduler: CentralScheduler, sessionRoot: string, adapterFor?: RunGoalOptions['adapterFor']): WorkflowCapability[] {
  const common = { repoRoot: configuration.repoRoot, timeoutMs: configuration.timeoutMs, scheduler, sessionRoot, workspace: configuration.workspace, ...assets(), adapterFor };
  const selection = (profile: GoalConfiguration['agents'][string]) => ({ agent: profile.agent, ...(profile.model !== undefined ? { model: profile.model } : {}) });
  return [ ...Object.entries(configuration.agents).map(([id, profile]) => createCoordinatedAgentCapability({ ...common, id, selection: selection(profile) })),
    createCoordinatedAgentCapability({ ...common, id: 'goal-verify', selection: selection(configuration.agents[configuration.verifier]!), requireVerification: true }) ];
}
// Metadata is needed while planning; opening sessions is possible only after graph validation.
const planningScheduler: CentralScheduler = {
  openSession: async () => { throw new Error('Agents cannot start during planning'); },
  setTaskState: async () => { throw new Error('Agents cannot start during planning'); }, close: async () => {},
};

function constraints(configuration: GoalConfiguration): string[] {
  return [
    `Inspect the repository read-only at ${configuration.repoRoot}. Do not change it during planning.`,
    'Decompose the goal into concrete tasks with acceptance criteria. Identify dependencies, disjoint write scopes, parallel opportunities, integration and final verification. Explain parallel/serial decisions in rationale.',
    'Emit a flat workflow of type: code tasks using only the listed agent capability IDs. Profiles bind trusted providers/models; do not invent profiles or invoke remote-cli/sub-workflows.',
    'Every task has literal inputs task: {value: DESCRIPTION}, writeScope: {value: [RELATIVE_PATHS]}, readOnly: {value: BOOLEAN}. Read-only tasks use an empty scope. Scopes are literal file/directory prefixes, no globs; dot covers the whole repository.',
    'Use depends_on for required data or ordering. Independent tasks with disjoint scopes can run in parallel. Overlapping write scopes must have a dependency. Downstream tasks see upstream changes in a new snapshot.',
    'Optional context input is an object containing upstream results, bound via {node: NAME} or {value: OBJECT}. Do not replace repository/code inspection with generic summaries.',
    'Exactly one final code task uses function: goal-verify, readOnly: {value: true}, writeScope: {value: []}. It transitively depends on every task and runs the goal acceptance checks. Expose its result in workflow outputs. No conditional tasks or failure-tolerant trigger rules.',
    'Workers may exchange messages through the provided agent-coordination skill. Required execution dependencies belong in depends_on. Never require waiting for a queued agent to send a message; the central scheduler has bounded slots.',
    `Operator writable paths: ${JSON.stringify(configuration.allowedWritePaths)}. Snapshot selection: ${JSON.stringify(configuration.workspace)}.`,
    'Use workflow input {type: object, properties: {goal: {type: string}}, required: [goal], additionalProperties: false}. Verification must produce explicit verified:true and evidence only after checks succeed; agent exit success alone does not prove acceptance.',
    ...configuration.constraints,
  ];
}

/** Autonomous planning -> persisted portable workflow -> coordinated, isolated DAG execution. */
export async function runGoal(options: RunGoalOptions): Promise<GoalResult> {
  if (typeof options.goal !== 'string' || !options.goal.trim() || options.goal.length > 100000) throw new Error('Goal must contain 1 to 100000 characters');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(options.runId)) throw new Error('Invalid goal run ID');
  options.signal?.throwIfAborted();
  const configuration = parseGoalConfiguration(options.configuration);
  const store = new FileWorkflowStore(options.storeRoot);
  const relative = path.relative(configuration.repoRoot, store.root);
  if (!relative || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))) throw new Error('Goal storeRoot must be outside the repository');
  const release = await store.acquireRun(`goal-owner/${options.runId}`);
  let scheduler: CentralScheduler | undefined;
  try {
    const registry = new WorkflowRegistry(store);
    // A 128-bit directory identity keeps Windows agent cwd paths comfortably
    // short; the full identity is still checked by the store and ownership file.
    const directory = path.join(store.root, 'goal-runs', contentHash(options.runId).slice(7, 39));
    fs.mkdirSync(directory, { recursive: true });
    let yamlFile = path.join(directory, 'workflow.yaml');
    const rationaleFile = path.join(directory, 'rationale.txt');
    const goalHash = contentHash(options.goal), configHash = contentHash(canonicalJson(configuration as unknown as JsonValue));
    const key = `goal-entry/${options.runId}`, existing = await store.read(key);
    const sourceKey = `goal-source/${options.runId}`;
    const source = await store.read(sourceKey);
    const sourceHash = captureWorkspace(configuration.repoRoot, configuration.workspace).hash;
    if (source && (source.value as JsonObject).hash !== sourceHash) throw new Error('Repository content changed since this goal checkpoint; use a new run ID');
    if (!source) await store.compareAndSwap(sourceKey, null, { hash: sourceHash });
    let plan: WorkflowPlan;
    const validateGoalInput = (candidate: WorkflowPlan) => {
      const errors = validateData({ goal: options.goal }, candidate.workflows[candidate.root]!.definition.input, 'Goal workflow input');
      if (errors.length) throw new Error(errors.join('\n'));
    };
    const catalog = capabilities(configuration, planningScheduler, path.join(directory, 'tasks'), options.adapterFor);
    const reusedSources = options.reuseWorkflowFiles?.length ? loadReusableWorkflows(options.reuseWorkflowFiles, configuration) : [];
    let reusableSource: ReusableWorkflowSource | undefined;
    if (options.resume) {
      if (!existing) throw new Error('No saved goal plan exists; start a new run');
      const saved = existing.value as JsonObject;
      if (saved.formatVersion !== 1 || saved.goalHash !== goalHash || saved.configHash !== configHash) throw new Error('Goal or operator configuration changed; use a new run ID');
      plan = saved.plan as unknown as WorkflowPlan;
      if (reusedSources.length && canonicalJson(reusedSources.map(source => ({ file: source.file, hash: source.hash }))) !== canonicalJson(saved.reuse ?? [])) throw new Error('Reusable source selection changed; use a new run ID');
      await verifyWorkflowPlan(plan, { store, capabilities: catalog });
    } else if (reusedSources.length) {
      if (existing) throw new Error('Goal run ID already has a plan; use --resume or a new ID');
      const proposal = await compileReusableWorkflow({ sources: reusedSources, configuration, registry, capabilities: catalog,
        policy: { allowedEffects: ['filesystem.write', 'model.invoke', 'agent.message'], requiredCapabilities: ['goal-verify'], maxNodes: 128, maxDepth: 1, maxRetries: 2 } });
      validateGoalInput(proposal.plan);
      plan = proposal.plan; reusableSource = proposal.source;
      for (const source of reusedSources) await store.putArtifact(source.yaml);
      await store.compareAndSwap(key, null, { formatVersion: 1, goalHash, configHash, rationale: proposal.rationale,
        reuse: reusedSources.map(source => ({ file: source.file, hash: source.hash })), reuseBaseSourceHash: proposal.source.hash, plan: plan as unknown as JsonValue });
    } else {
      if (existing) throw new Error('Goal run ID already has a plan; use --resume or a new ID');
      const planningOutput = await createGoalPlanningOutput({ storeRoot: store.root, runId: options.runId, goal: options.goal, selection: configuration.planner });
      try {
        const rawPlanner = options.planner ?? createAgentWorkflowPlanner({ selection: configuration.planner,
          adapterFor: id => planningOutput.wrap((options.adapterFor ?? getLocalAgent)(id)), directory: path.join(directory, 'planning'), timeoutMs: configuration.planningTimeoutMs,
          log: line => options.onEvent?.({ sequence: 0, type: 'goal.planning', at: Date.now(), data: { message: line } }) });
        const planner: WorkflowPlanner = { plan: async request => {
          const proposal = await rawPlanner.plan(request);
          validateGoalWorkflow(parseWorkflowDefinition(proposal.yaml), configuration);
          return proposal;
        } };
        const proposal = await planWorkflow({ task: options.goal, input: { goal: options.goal }, constraints: constraints(configuration), planner,
          registry, capabilities: catalog, maxAttempts: configuration.maxPlanningAttempts, signal: options.signal,
          policy: { allowedEffects: ['filesystem.write', 'model.invoke', 'agent.message'], requiredCapabilities: ['goal-verify'], maxNodes: 128, maxDepth: 1, maxRetries: 2 } });
        plan = proposal.plan;
        await store.compareAndSwap(key, null, { formatVersion: 1, goalHash, configHash, rationale: proposal.rationale, plan: plan as unknown as JsonValue });
        await planningOutput.finish('completed');
      } catch (error) {
        await planningOutput.finish(options.signal?.aborted ? 'cancelled' : 'failed', error instanceof Error ? error.message : String(error));
        throw error;
      }
    }
    // Materialize from the authoritative entry idempotently, including crash recovery.
    const entry = (await store.read(key))!.value as JsonObject;
    const materialize = (file: string, text: string) => {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (stat && (!stat.isFile() || stat.isSymbolicLink() || fs.readFileSync(file, 'utf8') !== text)) throw new Error('Saved goal review artifact changed; use a new run ID');
      if (!stat) fs.writeFileSync(file, text, { flag: 'wx', mode: 0o600 });
    };
    materialize(yamlFile, await store.getArtifact(plan.workflows[plan.root]!.yamlRef));
    materialize(rationaleFile, String(entry.rationale));
    materialize(path.join(directory, 'ownership.json'), JSON.stringify({ runId: options.runId, directory, repository: configuration.repoRoot,
      purpose: 'Goal plan, isolated task snapshots and execution evidence' }, null, 2));
    const originalYaml = await store.getArtifact(plan.workflows[plan.root]!.yamlRef);
    let review = await createWorkflowReview({ store, runId: options.runId, goalHash, configHash, plan, yaml: originalYaml, approvalRequired: !!options.workflowNeedApproval });
    validateGoalInput(review.plan);
    if (review.yaml !== originalYaml) {
      yamlFile = path.join(directory, 'revisions', review.sourceHash.slice(7), 'workflow.yaml');
      fs.mkdirSync(path.dirname(yamlFile), { recursive: true }); materialize(yamlFile, review.yaml);
    }
    const compile = async (yaml: string) => {
      const compiled = await compileReviewedGoalWorkflow(yaml, { store, capabilities: catalog, configuration });
      validateGoalInput(compiled);
      return compiled;
    };
    await options.onWorkflowReady?.({ review, compile });
    if (options.planOnly) {
      review = (await readWorkflowReview(store, options.runId))!;
      validateGoalInput(review.plan);
      if (review.yaml !== originalYaml) {
        yamlFile = path.join(directory, 'revisions', review.sourceHash.slice(7), 'workflow.yaml');
        fs.mkdirSync(path.dirname(yamlFile), { recursive: true }); materialize(yamlFile, review.yaml);
      }
      return { plan: review.plan, yamlFile, rationaleFile, review };
    }
    for (;;) {
      review = await waitForWorkflowApproval({ store, runId: options.runId, signal: options.signal });
      validateGoalInput(review.plan);
      try { review = await claimWorkflowExecution({ store, runId: options.runId, expectedRevision: review.revision, sourceHash: review.sourceHash, planHash: review.plan.hash }); break; }
      catch (error) { if (!(error instanceof WorkflowConflictError)) throw error; }
    }
    plan = review.plan;
    validateGoalInput(plan);
    if (review.yaml !== originalYaml) {
      yamlFile = path.join(directory, 'revisions', review.sourceHash.slice(7), 'workflow.yaml');
      fs.mkdirSync(path.dirname(yamlFile), { recursive: true }); materialize(yamlFile, review.yaml);
    }
    if (!reusableSource && (entry.reuse || reusedSources.length)) reusableSource = { file: yamlFile, yaml: review.yaml, hash: review.sourceHash, definition: plan.workflows[plan.root]!.definition };
    if (reusableSource) reusableSource = { ...reusableSource, yaml: review.yaml, hash: review.sourceHash, definition: plan.workflows[plan.root]!.definition };
    const definition = plan.workflows[plan.root]!.definition;
    validateGoalWorkflow(definition, configuration);
    options.signal?.throwIfAborted();
    scheduler = await createCentralScheduler({ store, runId: options.runId, taskIds: definition.nodes.map(node => node.name) });
    // Reconcile durable scheduler states with the actual run before opening replacement sessions.
    const savedRun = await store.read(`runs/${options.runId}`);
    const record = savedRun?.value as unknown as WorkflowRunRecord | undefined;
    for (const node of definition.nodes) {
      const previous = record?.nodes[node.name];
      await scheduler.setTaskState(node.name, previous?.status === 'completed' ? 'completed' : 'pending');
    }
    const resources = Object.fromEntries(Object.entries(configuration.agents).map(([id, profile]) => [`goal-agent-${id}`, profile.capacity]));
    resources['goal-agent-goal-verify'] = 1;
    let checkpointQueue = Promise.resolve();
    const execution = capabilities(configuration, scheduler, path.join(directory, 'tasks'), options.adapterFor).map(capability => ({
      ...capability, execute: async (input: JsonObject, context: Parameters<WorkflowCapability['execute']>[1]) => {
        const result = await capability.execute({ ...input, task: `${String(input.task)}\nOverall authorized goal: ${options.goal}` }, context);
        const checkpoint = checkpointQueue.then(async () => {
          const current = await store.read(sourceKey);
          await store.compareAndSwap(sourceKey, current!.revision, { hash: captureWorkspace(configuration.repoRoot, configuration.workspace).hash });
        });
        checkpointQueue = checkpoint;
        await checkpoint;
        return result;
      },
    }));
    const reconcile = async (run: WorkflowRunRecord) => {
      for (const node of definition.nodes) {
        const status = run.nodes[node.name]?.status;
        await scheduler!.setTaskState(node.name, status === 'completed' ? 'completed' : run.status === 'cancelled' ? 'cancelled'
          : status === 'failed' ? 'failed' : status === 'skipped' ? 'skipped' : run.status === 'failed' ? 'skipped' : 'pending');
      }
    };
    let retrospectiveFile: string | undefined;
    const finalize = async (run: WorkflowRunRecord) => {
      review = await finishWorkflowReview({ store, runId: options.runId, planHash: plan.hash, status: run.status === 'succeeded' ? 'completed' : run.status === 'cancelled' ? 'cancelled' : 'failed' });
      if (reusableSource) {
        const originals = reusedSources.length ? reusedSources : await Promise.all((entry.reuse as unknown as { file: string; hash: string }[]).map(async source => {
          const yaml = await store.getArtifact(source.hash); return { ...source, yaml, definition: parseWorkflowDefinition(yaml) };
        }));
        const retrospective = await reviewReusableWorkflow({ run, source: reusableSource, sources: originals, baseSourceHash: String(entry.reuseBaseSourceHash ?? contentHash(originalYaml)), configuration, registry, capabilities: catalog, directory, planner: options.reviewPlanner, signal: options.signal });
        retrospectiveFile = retrospective.reviewFile;
      }
    };
    try {
      const run = await executeWorkflowPlan({ plan, store, capabilities: execution,
        runId: options.runId, input: { goal: options.goal }, maxConcurrency: configuration.maxConcurrency, resources,
        resume: options.resume && !!savedRun, signal: options.signal, onEvent: options.onEvent });
      await reconcile(run);
      await finalize(run);
      return { plan, yamlFile, rationaleFile, run, review, ...(retrospectiveFile ? { retrospectiveFile } : {}) };
    } catch (error) {
      const failed = await store.read(`runs/${options.runId}`);
      if (failed) {
        const record = failed.value as unknown as WorkflowRunRecord;
        await reconcile(record);
        if (record.status !== 'running') {
          try { await finalize(record); }
          catch (reviewError) { options.onEvent?.({ sequence: 0, type: 'goal.review.failed', at: Date.now(), data: { message: reviewError instanceof Error ? reviewError.message : String(reviewError) } }); }
        }
      }
      throw error;
    }
  } finally { try { await scheduler?.close(); } finally { release(); } }
}
