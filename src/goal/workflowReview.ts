import { compileWorkflowPlan, contentHash, parseWorkflowDefinition, verifyWorkflowPlan, WorkflowConflictError, WorkflowRegistry,
  type JsonValue, type WorkflowCapability, type WorkflowPlan, type WorkflowStore } from '@nomi-ai/workflow';
import type { GoalConfiguration } from './configuration';
import { validateGoalWorkflow } from './validateGoalWorkflow';

export interface WorkflowReview {
  revision: number;
  runId: string;
  goalHash: string;
  configHash: string;
  approvalRequired: boolean;
  sourceHash: string;
  yaml: string;
  plan: WorkflowPlan;
  updatedAt: number;
  executionStatus?: 'executing' | 'completed' | 'failed' | 'cancelled';
  finishedAt?: number;
  approval?: { sourceHash: string; planHash: string; sourceRevision: number; approvedAt: number };
  executionPlanHash?: string;
}
type ReviewDocument = Omit<WorkflowReview, 'revision' | 'yaml'> & { formatVersion: 1; yamlRef: string };
function key(runId: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(runId)) throw new Error('Invalid workflow review run ID');
  return `workflow-review/${runId}`;
}
function source(yaml: string): void {
  if (typeof yaml !== 'string' || !yaml.trim() || Buffer.byteLength(yaml, 'utf8') > 2 * 1024 * 1024) throw new Error('Workflow source must contain 1 to 2097152 bytes');
}
const json = (value: unknown) => value as JsonValue;
export async function compileReviewedGoalWorkflow(yaml: string, options: {
  store: WorkflowStore; capabilities: WorkflowCapability[]; configuration: GoalConfiguration;
}): Promise<WorkflowPlan> {
  source(yaml);
  validateGoalWorkflow(parseWorkflowDefinition(yaml), options.configuration);
  return compileWorkflowPlan(yaml, { registry: new WorkflowRegistry(options.store), capabilities: options.capabilities,
    policy: { allowedEffects: ['filesystem.write', 'model.invoke', 'agent.message'], requiredCapabilities: ['goal-verify'], maxNodes: 128, maxDepth: 1, maxRetries: 2 } });
}
/** Immutable artifact-backed source; CAS revisions serialize edits, approval and execution. */
export async function readWorkflowReview(store: WorkflowStore, runId: string): Promise<WorkflowReview | null> {
  const saved = await store.read(key(runId));
  if (!saved) return null;
  const document = saved.value as unknown as ReviewDocument;
  if (!document || document.formatVersion !== 1 || document.runId !== runId || typeof document.approvalRequired !== 'boolean'
    || ![document.goalHash, document.configHash, document.sourceHash, document.yamlRef, document.plan?.hash].every(value => /^sha256:[0-9a-f]{64}$/.test(value))
    || !Number.isFinite(document.updatedAt)) throw new Error('Corrupt workflow review');
  const yaml = await store.getArtifact(document.yamlRef);
  if (contentHash(yaml) !== document.sourceHash || document.yamlRef !== document.sourceHash
    || document.plan.workflows[document.plan.root]?.yamlRef !== document.yamlRef) throw new Error('Workflow review source does not match its plan');
  const capabilities: WorkflowCapability[] = [];
  for (const locked of Object.values(document.plan.capabilities)) {
    const metadata = JSON.parse(await store.getArtifact(locked.hash)) as Omit<WorkflowCapability, 'execute'>;
    capabilities.push({ ...metadata, execute: async () => { throw new Error('Review capabilities cannot execute'); } });
  }
  await verifyWorkflowPlan(document.plan, { store, capabilities });
  if (document.approval && (document.approval.sourceHash !== document.sourceHash || document.approval.planHash !== document.plan.hash
    || !Number.isSafeInteger(document.approval.sourceRevision) || document.approval.sourceRevision >= saved.revision
    || !Number.isFinite(document.approval.approvedAt))) throw new Error('Corrupt workflow approval binding');
  if (document.executionPlanHash && (document.executionPlanHash !== document.plan.hash || (document.approvalRequired && !document.approval)
    || !['executing', 'completed', 'failed', 'cancelled'].includes(document.executionStatus!))) throw new Error('Corrupt workflow execution binding');
  if (!document.executionPlanHash && (document.executionStatus !== undefined || document.finishedAt !== undefined)) throw new Error('Corrupt workflow execution state');
  const { formatVersion: _formatVersion, yamlRef: _yamlRef, ...review } = document;
  return { ...review, yaml, revision: saved.revision };
}
export async function createWorkflowReview(options: {
  store: WorkflowStore; runId: string; goalHash: string; configHash: string; plan: WorkflowPlan; yaml: string; approvalRequired: boolean;
}): Promise<WorkflowReview> {
  source(options.yaml);
  const existing = await readWorkflowReview(options.store, options.runId);
  if (existing) {
    if (existing.goalHash !== options.goalHash || existing.configHash !== options.configHash) throw new Error('Workflow review context changed');
    if (options.approvalRequired && !existing.approvalRequired) {
      if (existing.executionPlanHash || await options.store.read(`runs/${options.runId}`)) throw new Error('Cannot add approval after workflow execution started');
      const current = await options.store.read(key(options.runId));
      await options.store.compareAndSwap(key(options.runId), existing.revision, json({ ...(current!.value as object), approvalRequired: true }));
    }
    return (await readWorkflowReview(options.store, options.runId))!;
  }
  if (options.approvalRequired && await options.store.read(`runs/${options.runId}`)) throw new Error('Cannot add approval after workflow execution started');
  const yamlRef = await options.store.putArtifact(options.yaml);
  if (options.plan.workflows[options.plan.root]?.yamlRef !== yamlRef) throw new Error('Workflow source does not match compiled plan');
  await options.store.compareAndSwap(key(options.runId), null, json({ formatVersion: 1, runId: options.runId,
    goalHash: options.goalHash, configHash: options.configHash, approvalRequired: options.approvalRequired,
    sourceHash: yamlRef, yamlRef, plan: options.plan, updatedAt: Date.now() }));
  return (await readWorkflowReview(options.store, options.runId))!;
}
async function editable(store: WorkflowStore, runId: string, expectedRevision: number): Promise<WorkflowReview> {
  const review = await readWorkflowReview(store, runId);
  if (!review) throw new Error('Workflow source is not available');
  if (review.revision !== expectedRevision) throw new WorkflowConflictError('Workflow source changed; reload before saving or approving');
  if (review.executionPlanHash || await store.read(`runs/${runId}`)) throw new Error('Workflow execution has started; save a new reusable workflow version instead');
  return review;
}
export async function saveWorkflowReview(options: {
  store: WorkflowStore; runId: string; expectedRevision: number; yaml: string; compile: (yaml: string) => Promise<WorkflowPlan>;
}): Promise<WorkflowReview> {
  source(options.yaml);
  const review = await editable(options.store, options.runId, options.expectedRevision);
  const plan = await options.compile(options.yaml), yamlRef = await options.store.putArtifact(options.yaml);
  if (plan.workflows[plan.root]?.yamlRef !== yamlRef) throw new Error('Edited workflow source does not match compiled plan');
  const document: ReviewDocument = { formatVersion: 1, runId: review.runId, goalHash: review.goalHash, configHash: review.configHash,
    approvalRequired: review.approvalRequired, yamlRef, sourceHash: yamlRef, plan, updatedAt: Date.now() };
  await options.store.compareAndSwap(key(options.runId), options.expectedRevision, json(document));
  return (await readWorkflowReview(options.store, options.runId))!;
}
export async function approveWorkflowReview(options: {
  store: WorkflowStore; runId: string; expectedRevision: number; sourceHash: string; planHash: string;
}): Promise<WorkflowReview> {
  const review = await editable(options.store, options.runId, options.expectedRevision);
  if (review.sourceHash !== options.sourceHash || review.plan.hash !== options.planHash) throw new WorkflowConflictError('Approval refers to an outdated workflow');
  const saved = await options.store.read(key(options.runId));
  await options.store.compareAndSwap(key(options.runId), options.expectedRevision, json({ ...(saved!.value as object),
    approval: { sourceHash: review.sourceHash, planHash: review.plan.hash, sourceRevision: review.revision, approvedAt: Date.now() } }));
  return (await readWorkflowReview(options.store, options.runId))!;
}
/** Claim before starting workers. A concurrent edit wins CAS or fails; it can never alter an executing plan. */
export async function claimWorkflowReview(options: { store: WorkflowStore; runId: string; expectedRevision: number }): Promise<WorkflowReview> {
  const review = await readWorkflowReview(options.store, options.runId);
  if (!review || review.revision !== options.expectedRevision) throw new WorkflowConflictError('Workflow changed before execution');
  if (review.approvalRequired && !review.approval) throw new Error('Explicit user approval is required before execution');
  if (!review.executionPlanHash || review.executionStatus !== 'executing') {
    const saved = await options.store.read(key(options.runId));
    const { finishedAt: _finishedAt, ...document } = saved!.value as Record<string, JsonValue>;
    await options.store.compareAndSwap(key(options.runId), options.expectedRevision, json({ ...document, executionPlanHash: review.plan.hash, executionStatus: 'executing' }));
  }
  return (await readWorkflowReview(options.store, options.runId))!;
}
export async function claimWorkflowExecution(options: { store: WorkflowStore; runId: string; expectedRevision: number; sourceHash: string; planHash: string }): Promise<WorkflowReview> {
  const review = await readWorkflowReview(options.store, options.runId);
  if (!review || review.sourceHash !== options.sourceHash || review.plan.hash !== options.planHash) throw new WorkflowConflictError('Execution refers to an outdated workflow');
  return claimWorkflowReview(options);
}
export async function finishWorkflowReview(options: { store: WorkflowStore; runId: string; planHash: string; status: 'completed' | 'failed' | 'cancelled' }): Promise<WorkflowReview> {
  const review = await readWorkflowReview(options.store, options.runId);
  if (!review || review.executionPlanHash !== options.planHash) throw new Error('Workflow completion does not match execution claim');
  const saved = await options.store.read(key(options.runId));
  await options.store.compareAndSwap(key(options.runId), review.revision, json({ ...(saved!.value as object), executionStatus: options.status, finishedAt: Date.now() }));
  return (await readWorkflowReview(options.store, options.runId))!;
}
export async function waitForWorkflowApproval(options: { store: WorkflowStore; runId: string; signal?: AbortSignal; pollMs?: number }): Promise<WorkflowReview> {
  const pollMs = options.pollMs ?? 250;
  if (!Number.isSafeInteger(pollMs) || pollMs < 10 || pollMs > 10000) throw new Error('Invalid workflow approval polling interval');
  for (;;) {
    options.signal?.throwIfAborted();
    const review = await readWorkflowReview(options.store, options.runId);
    if (!review) throw new Error('Workflow source is not available');
    if (!review.approvalRequired || review.approval) return review;
    await new Promise<void>((resolve, reject) => {
      const abort = () => { clearTimeout(timer); options.signal?.removeEventListener('abort', abort); reject(options.signal?.reason); };
      const timer = setTimeout(() => { options.signal?.removeEventListener('abort', abort); resolve(); }, pollMs);
      options.signal?.addEventListener('abort', abort, { once: true });
      if (options.signal?.aborted) abort();
    });
  }
}
