import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { stringify } from 'yaml';
import { compileWorkflowPlan, contentHash, parseWorkflowDefinition, WorkflowRegistry, type JsonValue } from '@nomi-ai/workflow';
import { FileWorkflowStore } from '@nomi-ai/workflow/node';
import { parseGoalConfiguration } from '../src/goal/configuration';
import { runGoal, type RunGoalOptions } from '../src/goal/runGoal';
import { approveWorkflowReview, readWorkflowReview, saveWorkflowReview } from '../src/goal/workflowReview';

function fixture(t: TestContext) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-goal-review-integration-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const repoRoot = path.join(directory, 'repo'); fs.mkdirSync(repoRoot); fs.writeFileSync(path.join(repoRoot, 'a.txt'), 'baseline');
  const storeRoot = path.join(directory, 'store'), store = new FileWorkflowStore(storeRoot);
  const configuration = parseGoalConfiguration({ repoRoot, planner: { agent: 'codex' }, agents: { worker: { agent: 'codex' } }, verifier: 'worker', allowedWritePaths: ['a.txt'] });
  let calls = 0;
  const prompts: string[] = [];
  const adapterFor: RunGoalOptions['adapterFor'] = agent => ({ id: agent, run: async input => {
    calls++; prompts.push(input.prompt);
    const session = JSON.parse(fs.readFileSync(input.env!.NOMI_AGENT_SESSION_FILE!, 'utf8'));
    if (session.taskId === 'check') {
      assert.equal(fs.readFileSync(path.join(input.repoRoot, 'a.txt'), 'utf8'), 'changed');
      fs.writeFileSync(path.join(input.repoRoot, '.nomi-task-result.json'), JSON.stringify({ summary: 'Verified artifact', verified: true, evidence: ['Read and compared a.txt with changed'] }));
    } else if (session.taskId === 'a') fs.writeFileSync(path.join(input.repoRoot, 'a.txt'), 'changed');
    return { ok: true, exitCode: 0, durationMs: 1, summary: 'Done' };
  } });
  const yaml = stringify({ name: 'review-integration', version: '1', description: 'A fixture for editable approval',
    input: { type: 'object', properties: { goal: { type: 'string' } }, required: ['goal'], additionalProperties: false },
    output: { type: 'object', properties: { result: { type: 'object' } }, required: ['result'], additionalProperties: false }, outputs: { result: { node: 'check' } },
    nodes: [ { name: 'a', type: 'code', function: 'worker', inputs: { task: { value: 'Write artifact original wording' }, writeScope: { value: ['a.txt'] }, readOnly: { value: false } } },
      { name: 'b', type: 'code', function: 'worker', depends_on: ['a'], inputs: { task: { value: 'Inspect artifact' }, writeScope: { value: [] }, readOnly: { value: true } } },
      { name: 'check', type: 'code', function: 'goal-verify', depends_on: ['a', 'b'], inputs: { task: { value: 'Verify artifact' }, writeScope: { value: [] }, readOnly: { value: true } } } ] });
  const options: RunGoalOptions = { goal: 'Write a verified artifact', configuration, storeRoot, runId: 'approval', adapterFor,
    planner: { plan: async () => ({ yaml, rationale: 'Order the writer and reader; final verification follows both' }) } };
  return { directory, store, yaml, options, prompts, calls: () => calls };
}

test('approval callback receives a compiled source before workers, saved edits invalidate approval and execution uses the saved revision', async t => {
  const f = fixture(t); let editedYaml = '';
  const result = await runGoal({ ...f.options, workflowNeedApproval: true, onWorkflowReady: async ({ review, compile }) => {
    assert.equal(f.calls(), 0); assert.equal(review.approvalRequired, true); assert.equal(review.plan.workflows[review.plan.root]!.yamlRef, review.sourceHash);
    const approved = await approveWorkflowReview({ store: f.store, runId: review.runId, expectedRevision: review.revision, sourceHash: review.sourceHash, planHash: review.plan.hash });
    editedYaml = review.yaml.replace('original wording', 'operator approved wording');
    const saved = await saveWorkflowReview({ store: f.store, runId: review.runId, expectedRevision: approved.revision, yaml: editedYaml, compile });
    assert.equal(saved.approval, undefined); assert.equal(f.calls(), 0);
    await assert.rejects(approveWorkflowReview({ store: f.store, runId: review.runId, expectedRevision: approved.revision, sourceHash: approved.sourceHash, planHash: approved.plan.hash }), /changed|outdated/);
    await approveWorkflowReview({ store: f.store, runId: saved.runId, expectedRevision: saved.revision, sourceHash: saved.sourceHash, planHash: saved.plan.hash });
  } });
  assert.equal(result.run!.status, 'succeeded'); assert.equal(f.calls(), 3);
  assert.equal(fs.readFileSync(result.yamlFile, 'utf8'), editedYaml);
  assert(f.prompts[0]!.includes('operator approved wording'));
  assert.equal(result.plan.workflows[result.plan.root]!.yamlRef, contentHash(editedYaml));
});

test('resume cannot drop the persisted approval requirement by omitting the CLI flag', async t => {
  const f = fixture(t);
  await runGoal({ ...f.options, workflowNeedApproval: true, planOnly: true });
  const controller = new AbortController();
  await assert.rejects(runGoal({ ...f.options, resume: true, signal: controller.signal, onWorkflowReady: ({ review }) => {
    assert.equal(review.approvalRequired, true); assert.equal(f.calls(), 0); controller.abort(new Error('Fixture cancels pending user approval'));
  } }), /pending user approval/);
  assert.equal(f.calls(), 0); assert.equal((await readWorkflowReview(f.store, f.options.runId))!.approval, undefined);
});

test('reuse skips planning, reviews every completed run and adopts a validated immutable next revision', async t => {
  const f = fixture(t), file = path.join(f.directory, 'operator-workflow.yaml'); fs.writeFileSync(file, f.yaml);
  const base = { ...f.options, reuseWorkflowFiles: [file], planner: { plan: async () => { throw new Error('Reuse must not call the planner'); } } };
  const first = await runGoal({ ...base, runId: 'reuse-first' });
  assert.equal(first.run!.status, 'succeeded'); assert(first.retrospectiveFile);
  const retrospective = JSON.parse(fs.readFileSync(first.retrospectiveFile!, 'utf8'));
  assert.equal(retrospective.candidate.executionVerified, false); assert.equal(fs.readFileSync(file, 'utf8'), f.yaml);
  const next = await runGoal({ ...base, runId: 'reuse-second' });
  assert.equal(next.plan.workflows[next.plan.root]!.definition.version, retrospective.candidate.version);
  assert.equal(next.run!.status, 'succeeded'); assert(next.retrospectiveFile); assert.notEqual(next.retrospectiveFile, first.retrospectiveFile);
});

test('a failed reused execution still finishes approval state and writes its evidence-based retrospective', async t => {
  const f = fixture(t), file = path.join(f.directory, 'operator-workflow.yaml'); fs.writeFileSync(file, f.yaml);
  await assert.rejects(runGoal({ ...f.options, runId: 'reuse-failed', reuseWorkflowFiles: [file],
    adapterFor: agent => ({ id: agent, run: async () => ({ ok: false, exitCode: 1, durationMs: 1, summary: 'Fixture provider failed' }) }) }), /failed/i);
  assert.equal((await readWorkflowReview(f.store, 'reuse-failed'))!.executionStatus, 'failed');
  const folder = path.join(f.options.storeRoot, 'goal-runs', contentHash('reuse-failed').slice(7, 39), 'workflow-reviews');
  const reviewFiles = fs.readdirSync(folder).map(name => path.join(folder, name, 'review.json'));
  assert.equal(reviewFiles.length, 1); assert.equal(JSON.parse(fs.readFileSync(reviewFiles[0]!, 'utf8')).status, 'failed');
});

test('a review planner receives terminal execution evidence and the authorized goal, then its validated revision is reused', async t => {
  const f = fixture(t), file = path.join(f.directory, 'planner-reviewed-workflow.yaml'); fs.writeFileSync(file, f.yaml);
  let reviewCalls = 0;
  const first = await runGoal({ ...f.options, runId: 'agent-reviewed-first', reuseWorkflowFiles: [file],
    planner: { plan: async () => { throw new Error('Reuse must not invoke initial planning'); } },
    reviewPlanner: { plan: async request => {
      reviewCalls++;
      assert.equal(f.calls(), 3, 'all workers and the final verifier finish before the review model is called');
      assert.equal((await readWorkflowReview(f.store, 'agent-reviewed-first'))!.executionStatus, 'completed');
      assert.equal(request.input.authorizedGoal, f.options.goal);
      const review = request.input.review as { status: string; evidence: string[]; planHash: string };
      assert.equal(review.status, 'succeeded');
      assert(review.evidence.some(line => line.includes('a: completed')));
      assert(review.evidence.some(line => line.includes('Final verifier check: completed')));
      assert(review.evidence.some(line => line.includes('committed events')));
      assert.equal(request.previousYaml, f.yaml);
      assert(request.capabilities.some(capability => capability.id === 'goal-verify'));
      const definition = parseWorkflowDefinition(request.previousYaml!);
      definition.description = 'Agent-reviewed graph with preserved task acceptance';
      definition.nodes.find(node => node.name === 'check')!.depends_on = ['b'];
      return { yaml: stringify(definition), rationale: 'Keep task contracts and required writer-to-reader ordering; clarify description and remove the redundant verifier edge.' };
    } } });
  assert.equal(reviewCalls, 1); assert.equal(first.run!.status, 'succeeded');
  const retrospective = JSON.parse(fs.readFileSync(first.retrospectiveFile!, 'utf8'));
  assert.equal(retrospective.candidate.executionVerified, false);
  assert.equal(fs.readFileSync(file, 'utf8'), f.yaml);
  const second = await runGoal({ ...f.options, runId: 'agent-reviewed-second', reuseWorkflowFiles: [file],
    planner: { plan: async () => { throw new Error('The validated next revision is selected directly'); } } });
  assert.equal(second.run!.status, 'succeeded');
  assert.equal(second.plan.workflows[second.plan.root]!.definition.version, retrospective.candidate.version);
  assert.equal(second.plan.workflows[second.plan.root]!.definition.description, 'Agent-reviewed graph with preserved task acceptance');
  assert.deepEqual(second.plan.workflows[second.plan.root]!.definition.nodes[0]!.inputs, first.plan.workflows[first.plan.root]!.definition.nodes[0]!.inputs);
  assert(f.prompts.slice(3).some(prompt => prompt.includes('original wording')));
});

test('plan-only returns the saved callback revision consistently in its review, plan and materialized YAML file', async t => {
  const f = fixture(t); let edited = '';
  const result = await runGoal({ ...f.options, runId: 'editable-plan-only', workflowNeedApproval: true, planOnly: true,
    onWorkflowReady: async ({ review, compile }) => {
      assert.equal(f.calls(), 0);
      edited = review.yaml.replace('original wording', 'saved plan-only wording');
      await saveWorkflowReview({ store: f.store, runId: review.runId, expectedRevision: review.revision, yaml: edited, compile });
    } });
  assert.equal(f.calls(), 0); assert.equal(result.run, undefined);
  assert.equal(result.review!.yaml, edited); assert.equal(result.review!.approval, undefined);
  assert.equal(result.review!.sourceHash, contentHash(edited));
  assert.equal(result.plan.workflows[result.plan.root]!.yamlRef, contentHash(edited));
  assert.equal(fs.readFileSync(result.yamlFile, 'utf8'), edited);
});

test('reuse plan-only rejects the real incompatible goal input regression before callbacks, approval or workers', async t => {
  const f = fixture(t), definition = parseWorkflowDefinition(f.yaml);
  definition.input = { type: 'object', properties: {}, required: [], additionalProperties: false };
  const file = path.join(f.directory, 'incompatible-reusable.yaml'); fs.writeFileSync(file, stringify(definition));
  let readyCalls = 0;
  await assert.rejects(runGoal({ ...f.options, runId: 'incompatible-reuse', reuseWorkflowFiles: [file], planOnly: true, workflowNeedApproval: true,
    planner: { plan: async () => { throw new Error('Reuse must not invoke planning'); } },
    onWorkflowReady: () => { readyCalls++; }
  }), /goal.*additional property is not allowed/);
  assert.equal(readyCalls, 0); assert.equal(f.calls(), 0);
  assert.equal(await f.store.read('runs/incompatible-reuse'), null);
  assert.equal(await readWorkflowReview(f.store, 'incompatible-reuse'), null);
});

test('saving an edited closed schema which drops actual goal is rejected without changing the review revision', async t => {
  const f = fixture(t);
  const result = await runGoal({ ...f.options, runId: 'reject-invalid-editor', planOnly: true, workflowNeedApproval: true,
    onWorkflowReady: async ({ review, compile }) => {
      const definition = parseWorkflowDefinition(review.yaml);
      definition.input = { type: 'object', properties: {}, required: [], additionalProperties: false };
      await assert.rejects(saveWorkflowReview({ store: f.store, runId: review.runId, expectedRevision: review.revision,
        yaml: stringify(definition), compile }), /goal.*additional property is not allowed/);
      assert.deepEqual(await readWorkflowReview(f.store, review.runId), review);
    } });
  assert.equal(result.review!.yaml, f.yaml); assert.equal(result.review!.approval, undefined); assert.equal(f.calls(), 0);
});

test('resume accepts a repaired authoritative review even when the legacy initial entry still contains an incompatible input schema', async t => {
  const f = fixture(t), runId = 'legacy-reviewed-repair';
  const planned = await runGoal({ ...f.options, runId, planOnly: true, workflowNeedApproval: true });
  const incompatible = parseWorkflowDefinition(planned.review!.yaml);
  incompatible.input = { type: 'object', properties: {}, required: [], additionalProperties: false };
  const oldYaml = stringify(incompatible);
  const capabilities = await Promise.all(Object.values(planned.plan.capabilities).map(async locked => ({
    ...JSON.parse(await f.store.getArtifact(locked.hash)), execute: async () => { throw new Error('Legacy fixture capabilities must never execute'); }
  })));
  const oldPlan = await compileWorkflowPlan(oldYaml, { registry: new WorkflowRegistry(f.store), capabilities, policy: planned.plan.policy });
  const entry = (await f.store.read(`goal-entry/${runId}`))!;
  await f.store.compareAndSwap(`goal-entry/${runId}`, entry.revision, { ...(entry.value as object), plan: oldPlan as unknown as JsonValue });
  // Simulate the pre-fix original checkpoint; the saved reviewed source is the repaired authority.
  fs.writeFileSync(planned.yamlFile, oldYaml);
  const resumed = await runGoal({ ...f.options, runId, resume: true, planOnly: true });
  assert.equal(resumed.plan.hash, planned.review!.plan.hash);
  assert.equal(resumed.review!.yaml, f.yaml); assert.equal(fs.readFileSync(resumed.yamlFile, 'utf8'), f.yaml);
  assert.equal(resumed.review!.approvalRequired, true); assert.equal(resumed.review!.approval, undefined); assert.equal(f.calls(), 0);
});
