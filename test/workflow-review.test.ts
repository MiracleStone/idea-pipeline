import assert from 'node:assert/strict';
import test from 'node:test';
import { stringify } from 'yaml';
import { contentHash, MemoryWorkflowStore, type WorkflowCapability } from '@nomi-ai/workflow';
import { parseGoalConfiguration } from '../src/goal/configuration';
import { approveWorkflowReview, claimWorkflowExecution, compileReviewedGoalWorkflow, createWorkflowReview, finishWorkflowReview,
  readWorkflowReview, saveWorkflowReview, waitForWorkflowApproval } from '../src/goal/workflowReview';

async function fixture(approvalRequired = true) {
  const store = new MemoryWorkflowStore();
  const configuration = parseGoalConfiguration({ repoRoot: process.cwd(), planner: { agent: 'codex' }, agents: { worker: { agent: 'codex' } }, verifier: 'worker', allowedWritePaths: ['allowed.txt'] });
  const capability: WorkflowCapability = { id: 'goal-verify', version: '1', description: 'Read-only acceptance check',
    input: { type: 'object' }, output: { type: 'object' }, effects: ['model.invoke'], execute: async () => { throw new Error('No agents may run in review tests'); } };
  const yaml = (description = 'Initial source') => stringify({ name: 'review-test', version: '1', description,
    input: { type: 'object' }, output: { type: 'object' }, outputs: { result: { node: 'verify' } },
    nodes: [{ name: 'verify', type: 'code', function: 'goal-verify', inputs: { task: { value: 'Read and verify the acceptance result' }, readOnly: { value: true }, writeScope: { value: [] } } }] });
  const compile = (text: string) => compileReviewedGoalWorkflow(text, { store, capabilities: [capability], configuration });
  const context = { store, runId: 'review-run', goalHash: contentHash('Goal'), configHash: contentHash('Configuration'), approvalRequired };
  const review = await createWorkflowReview({ ...context, yaml: yaml(), plan: await compile(yaml()) });
  return { ...context, yaml, compile, review };
}
test('explicit approval binds source and plan, execution claim freezes edits, and terminal status is retained', async () => {
  const { store, runId, review, compile, yaml } = await fixture();
  await assert.rejects(claimWorkflowExecution({ store, runId, expectedRevision: review.revision, sourceHash: review.sourceHash, planHash: review.plan.hash }), /Explicit user approval/);
  const approved = await approveWorkflowReview({ store, runId, expectedRevision: review.revision, sourceHash: review.sourceHash, planHash: review.plan.hash });
  assert.equal(approved.approval!.sourceRevision, review.revision);
  const executing = await claimWorkflowExecution({ store, runId, expectedRevision: approved.revision, sourceHash: approved.sourceHash, planHash: approved.plan.hash });
  assert.equal(executing.executionStatus, 'executing');
  await assert.rejects(saveWorkflowReview({ store, runId, expectedRevision: executing.revision, yaml: yaml('Edit'), compile }), /execution has started/);
  await assert.rejects(approveWorkflowReview({ store, runId, expectedRevision: executing.revision, sourceHash: executing.sourceHash, planHash: executing.plan.hash }), /execution has started/);
  const finished = await finishWorkflowReview({ store, runId, planHash: executing.plan.hash, status: 'completed' });
  assert.equal(finished.executionStatus, 'completed');
  assert.equal(finished.yaml, yaml());
});
test('edits preserve immutable old source, revoke approval and reject stale approval or execution', async () => {
  const { store, runId, review, compile, yaml } = await fixture();
  const approved = await approveWorkflowReview({ store, runId, expectedRevision: review.revision, sourceHash: review.sourceHash, planHash: review.plan.hash });
  const edited = await saveWorkflowReview({ store, runId, expectedRevision: approved.revision, yaml: yaml('Revised arrangement'), compile });
  assert.equal(edited.approval, undefined);
  assert.notEqual(edited.plan.hash, review.plan.hash);
  assert.equal(await store.getArtifact(review.sourceHash), yaml());
  await assert.rejects(approveWorkflowReview({ store, runId, expectedRevision: edited.revision, sourceHash: review.sourceHash, planHash: review.plan.hash }), /outdated/);
  await assert.rejects(claimWorkflowExecution({ store, runId, expectedRevision: approved.revision, sourceHash: approved.sourceHash, planHash: approved.plan.hash }), /outdated/);
});
test('concurrent saves use CAS and invalid or unauthorized source leaves the current revision untouched', async () => {
  const { store, runId, review, compile, yaml } = await fixture();
  await assert.rejects(saveWorkflowReview({ store, runId, expectedRevision: review.revision, yaml: yaml().replace('goal-verify', 'untrusted-agent'), compile }), /goal-verify/);
  assert.equal((await readWorkflowReview(store, runId))!.revision, review.revision);
  const results = await Promise.allSettled(['A', 'B'].map(description => saveWorkflowReview({ store, runId, expectedRevision: review.revision, yaml: yaml(description), compile })));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter(result => result.status === 'rejected').length, 1);
});
test('approval requirement survives resume omission and can only be strengthened before execution', async () => {
  const f = await fixture();
  const resumed = await createWorkflowReview({ ...f, approvalRequired: false, yaml: f.review.yaml, plan: f.review.plan });
  assert.equal(resumed.approvalRequired, true);
  const optional = await fixture(false);
  const required = await createWorkflowReview({ ...optional, approvalRequired: true, yaml: optional.review.yaml, plan: optional.review.plan });
  assert.equal(required.approvalRequired, true);
  await assert.rejects(createWorkflowReview({ ...f, goalHash: contentHash('Changed goal'), yaml: f.review.yaml, plan: f.review.plan }), /context changed/);
});
test('waiting does not execute, reacts to approval and aborts promptly without auto-approval', async () => {
  const { store, runId, review } = await fixture();
  const controller = new AbortController();
  const cancelled = waitForWorkflowApproval({ store, runId, signal: controller.signal, pollMs: 10 });
  controller.abort(new Error('Stop review wait'));
  await assert.rejects(cancelled, /Stop review wait/);
  assert.equal((await readWorkflowReview(store, runId))!.approval, undefined);
  const pending = waitForWorkflowApproval({ store, runId, pollMs: 10 });
  await approveWorkflowReview({ store, runId, expectedRevision: review.revision, sourceHash: review.sourceHash, planHash: review.plan.hash });
  assert.equal((await pending).approval!.planHash, review.plan.hash);
});
test('approval cannot target another run and tampered persistent source or plan bindings fail closed', async () => {
  const { store, runId, review } = await fixture();
  await assert.rejects(approveWorkflowReview({ store, runId: 'different-run', expectedRevision: review.revision, sourceHash: review.sourceHash, planHash: review.plan.hash }), /not available/);
  const saved = (await store.read(`workflow-review/${runId}`))!;
  await store.compareAndSwap(`workflow-review/${runId}`, saved.revision, { ...(saved.value as object), sourceHash: contentHash('tampered') });
  await assert.rejects(readWorkflowReview(store, runId), /source does not match/);
  await assert.rejects(waitForWorkflowApproval({ store, runId, pollMs: 10 }), /source does not match/);
});
