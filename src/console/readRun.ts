import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson, contentHash, verifyWorkflowPlan, type JsonValue, type WorkflowCapability, type WorkflowPlan, type WorkflowRunEvent, type WorkflowRunRecord } from '@nomi-ai/workflow';
import { FileWorkflowStore } from '@nomi-ai/workflow/node';
import type { CentralMessage } from '../coordination/centralScheduler';
import { readGoalNodeOutput, type GoalNodeOutputOptions, type GoalNodeOutputView } from '../observability/goalNodeOutput';
import { readGoalPlanningOutput, readGoalPlanningRecord, type GoalPlanningRecord } from '../observability/goalPlanningOutput';
import { readWorkflowReview } from '../goal/workflowReview';

export interface ConsoleNode {
  path: string; title: string; type: string; capability?: string; agent?: string; model?: string; task?: string;
  dependencies: string[]; state: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'skipped'; attempt: number;
  startedAt?: number; finishedAt?: number; error?: string; output?: unknown;
}
export interface ConsoleSnapshot { kind: 'goal' | 'workflow'; runId: string; title: string; planId: string; rootWorkflow: string; nodes: ConsoleNode[]; events: WorkflowRunEvent[]; messages: CentralMessage[]; runStatus: string; retrospectiveHash?: string }
function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value); }
function storeFor(options: { storeRoot: string; runId: string }): FileWorkflowStore {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(options.runId)) throw new Error('Invalid console run ID');
  for (const part of ['', 'documents', 'artifacts', 'locks']) {
    const stat = fs.lstatSync(part ? path.join(options.storeRoot, part) : options.storeRoot);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Console requires an existing regular store without links');
  }
  return new FileWorkflowStore(options.storeRoot);
}
async function readVerified(options: { storeRoot: string; runId: string }) {
  const store = storeFor(options);
  const goal = await store.read(`goal-entry/${options.runId}`), generic = await store.read(`workflow-entry/${contentHash(options.runId).slice(7)}`);
  if (goal && generic) throw new Error('Ambiguous console run entries');
  const entry = goal ?? generic;
  if (!entry || !object(entry.value) || entry.value.formatVersion !== 1 || !object(entry.value.plan)) throw new Error('Console run plan does not exist or is corrupt');
  const review = await readWorkflowReview(store, options.runId);
  const plan = review?.plan ?? entry.value.plan as unknown as WorkflowPlan;
  if (!object(plan.capabilities)) throw new Error('Corrupt console plan');
  const capabilities: WorkflowCapability[] = [];
  for (const locked of Object.values(plan.capabilities)) {
    if (!object(locked) || typeof locked.hash !== 'string') throw new Error('Corrupt capability lock');
    const text = await store.getArtifact(locked.hash);
    const metadata: unknown = JSON.parse(text);
    if (!object(metadata)) throw new Error('Corrupt capability metadata');
    capabilities.push({ ...metadata, execute: async () => { throw new Error('Console capabilities are read-only'); } } as unknown as WorkflowCapability);
  }
  await verifyWorkflowPlan(plan, { store, capabilities });
  const saved = await store.read(`runs/${options.runId}`);
  let run: WorkflowRunRecord | undefined;
  if (saved) {
    run = saved.value as unknown as WorkflowRunRecord;
    if (!object(run) || run.formatVersion !== 1 || run.id !== options.runId || !object(run.plan) || canonicalJson(run.plan as unknown as JsonValue) !== canonicalJson(plan as unknown as JsonValue)
      || !object(run.nodes) || !Array.isArray(run.events) || !['running', 'succeeded', 'failed', 'cancelled'].includes(run.status)
      || run.events.some((event, index) => !object(event) || event.sequence !== index + 1 || typeof event.type !== 'string' || !Number.isFinite(event.at) || (event.nodePath !== undefined && typeof event.nodePath !== 'string') || (event.data !== undefined && !object(event.data)))) throw new Error('Corrupt console run record');
  }
  return { store, plan, capabilities, run, review, kind: goal ? 'goal' as const : 'workflow' as const };
}

export async function readConsoleRun(options: { storeRoot: string; runId: string }): Promise<ConsoleSnapshot> {
  const initialStore = storeFor(options), planning = await readGoalPlanningRecord(options);
  const planningNode = (record: GoalPlanningRecord): ConsoleNode => ({ path: '@planner', title: '目标规划', type: 'planning', task: record.goal,
    agent: record.selection.agent, ...(record.selection.model === undefined ? {} : { model: record.selection.model }), dependencies: [],
    state: record.status, attempt: record.attempts.length, startedAt: record.startedAt,
    ...(record.finishedAt === undefined ? {} : { finishedAt: record.finishedAt }), ...(record.error === undefined ? {} : { error: record.error }) });
  if (planning && !(await initialStore.read(`goal-entry/${options.runId}`))) {
    if (await initialStore.read(`workflow-entry/${contentHash(options.runId).slice(7)}`)) throw new Error('Ambiguous console run entries');
    return { kind: 'goal', runId: options.runId, title: planning.goal, planId: '', rootWorkflow: '', nodes: [planningNode(planning)], events: [], messages: [],
      runStatus: planning.status === 'running' ? 'planning' : planning.status === 'completed' ? 'planned' : `planning-${planning.status}` };
  }
  const { store, plan, capabilities, run, review, kind } = await readVerified(options);
  const nodes: ConsoleNode[] = [], byCapability = new Map(capabilities.map(capability => [capability.id, capability]));
  const flatten = (key: string, prefix: string, inherited: string[]) => {
    const locked = plan.workflows[key]!;
    for (const node of locked.definition.nodes) {
      const nodePath = prefix ? `${prefix}/${node.name}` : node.name;
      const dependencies = (node.depends_on ?? []).map(name => prefix ? `${prefix}/${name}` : name);
      if (!dependencies.length) dependencies.push(...inherited);
      const record = run?.nodes[nodePath];
      if (record && (!['running', 'completed', 'skipped', 'failed'].includes(record.status) || !Number.isSafeInteger(record.attempt) || record.attempt < 0
        || (record.startedAt !== undefined && !Number.isFinite(record.startedAt)) || (record.completedAt !== undefined && !Number.isFinite(record.completedAt)) || (record.error !== undefined && typeof record.error !== 'string'))) throw new Error('Corrupt console node record');
      const capability = node.type === 'code' ? node.function : node.type === 'llm' ? node.runner ?? 'llm' : node.type === 'remote-cli' ? node.runner ?? 'remote-cli' : undefined;
      let agent: string | undefined, model: string | undefined;
      const description = capability ? byCapability.get(capability)?.description : undefined;
      const selection = description?.match(/Run trusted local worker (\{.*?\}) with central scheduler/);
      if (selection) {
        try { const profile = JSON.parse(selection[1]!) as Record<string, unknown>; if (typeof profile.agent === 'string') agent = profile.agent; if (typeof profile.model === 'string') model = profile.model; }
        catch { /* Free-form capability descriptions are not a mandatory model contract. */ }
      }
      if (object(record?.output)) { if (typeof record.output.agent === 'string') agent = record.output.agent; if (typeof record.output.model === 'string') model = record.output.model; }
      const opened = run?.events.findLast(event => event.nodePath === nodePath && event.type === 'capability_event' && event.data?.type === 'agent.output.opened');
      if (opened?.data && typeof opened.data.agent === 'string') {
        agent = opened.data.agent;
        model = typeof opened.data.model === 'string' ? opened.data.model : undefined;
      }
      const task = node.inputs?.task;
      nodes.push({ path: nodePath, title: node.brief ?? node.description ?? node.name, type: node.type,
        ...(capability ? { capability } : {}), ...(agent ? { agent } : {}), ...(model ? { model } : {}),
        ...(task && 'value' in task && typeof task.value === 'string' ? { task: task.value } : {}), dependencies,
        state: record && record.status !== 'running' ? record.status : run?.status === 'cancelled' ? 'cancelled' : record?.status ?? (run?.status === 'failed' ? 'skipped' : 'pending'),
        attempt: record?.attempt ?? 0, ...(record?.startedAt !== undefined ? { startedAt: record.startedAt } : {}), ...(record?.completedAt !== undefined ? { finishedAt: record.completedAt } : {}),
        ...(record?.error !== undefined ? { error: record.error } : {}), ...(record && Object.hasOwn(record, 'output') ? { output: record.output } : {}) });
      if (node.type === 'sub-workflow') flatten(locked.children[node.name]!, nodePath, dependencies);
    }
  };
  flatten(plan.root, '', []);
  const paths = new Set(nodes.map(node => node.path));
  if (run && (Object.keys(run.nodes).some(key => !paths.has(key)) || run.events.some(event => event.nodePath !== undefined && !paths.has(event.nodePath)))) throw new Error('Run refers to an unknown planned node');
  const coordination = await store.read(`coordination/${encodeURIComponent(options.runId)}`), messages: CentralMessage[] = [];
  if (coordination) {
    const doc = coordination.value as unknown as { formatVersion: number; runId: string; messages: CentralMessage[] };
    if (!object(doc) || doc.formatVersion !== 1 || doc.runId !== options.runId || !Array.isArray(doc.messages) || doc.messages.length > 10000) throw new Error('Corrupt console coordination');
    for (const [index, message] of doc.messages.entries()) {
      if (!object(message) || message.sequence !== index + 1 || typeof message.from !== 'string' || typeof message.to !== 'string' || !paths.has(message.from) || !paths.has(message.to)
        || typeof message.body !== 'string' || Buffer.byteLength(message.body) > 16384 || !Number.isFinite(message.at) || (message.type !== undefined && !['progress', 'request', 'report'].includes(message.type))
        || (message.idempotencyKey !== undefined && (typeof message.idempotencyKey !== 'string' || !message.idempotencyKey || message.idempotencyKey.length > 256))) throw new Error('Corrupt console message');
      messages.push({ sequence: message.sequence, from: message.from, to: message.to, body: message.body, at: message.at, ...(message.type ? { type: message.type } : {}), ...(message.idempotencyKey ? { idempotencyKey: message.idempotencyKey } : {}) });
    }
  }
  const root = plan.workflows[plan.root]!.definition;
  const runHash = run ? contentHash(canonicalJson(run as unknown as JsonValue)) : undefined;
  const retrospective = runHash ? await store.read(`goal-reviews/${runHash.slice(7)}`) : null;
  if (planning && kind === 'goal') nodes.unshift(planningNode(planning));
  return { kind, runId: options.runId, title: root.description || root.name, planId: plan.hash, rootWorkflow: plan.root, nodes, events: run?.events ?? [], messages,
    runStatus: run?.status ?? (review?.approvalRequired && !review.approval ? 'awaiting-approval' : 'planned'), ...(retrospective ? { retrospectiveHash: runHash } : {}) };
}

/** Exact retained YAML and public review state; never accepts browser-selected host paths. */
export async function readConsoleWorkflowSource(options: { storeRoot: string; runId: string }) {
  const { store, plan, review, run } = await readVerified(options);
  const sources = await Promise.all(Object.entries(plan.workflows).map(async ([name, workflow]) => ({ name, hash: workflow.yamlRef, yaml: await store.getArtifact(workflow.yamlRef) })));
  const savedReview = run ? await store.read(`goal-reviews/${contentHash(canonicalJson(run as unknown as JsonValue)).slice(7)}`) : null;
  const retrospective = savedReview?.value as JsonValue | undefined;
  if (object(retrospective) && object(retrospective.candidate) && typeof retrospective.candidate.yamlRef === 'string') {
    const yaml = await store.getArtifact(retrospective.candidate.yamlRef);
    if (contentHash(yaml) !== retrospective.candidate.yamlRef) throw new Error('Corrupt optimized workflow source');
    sources.push({ name: 'next-revision', hash: retrospective.candidate.yamlRef, yaml });
  }
  return { runId: options.runId, root: plan.root, planHash: plan.hash, sources,
    review: review ? { revision: review.revision, sourceHash: review.sourceHash, planHash: review.plan.hash, approvalRequired: review.approvalRequired,
      state: review.executionStatus ?? (review.approval ? 'approved' : review.approvalRequired ? 'awaiting-approval' : 'ready'), updatedAt: review.updatedAt,
      approvedAt: review.approval?.approvedAt } : null,
    canSave: false, canApprove: !!review?.approvalRequired && !review.approval && !review.executionPlanHash && !run,
    ...(retrospective ? { retrospective } : {}) };
}

export async function readConsoleNodeOutput(options: GoalNodeOutputOptions): Promise<GoalNodeOutputView> {
  const snapshot = await readConsoleRun(options), node = snapshot.nodes.find(item => item.path === options.nodePath);
  if (!node) throw new Error('Unknown console node');
  if (snapshot.kind === 'goal') return options.nodePath === '@planner' ? readGoalPlanningOutput(options) : readGoalNodeOutput(options);
  if (options.ref) throw new Error('Output reference does not belong to this node');
  return { nodePath: options.nodePath, attempts: [], unavailable: node.attempt > 0 ? 'not-recorded' : 'not-started' };
}
