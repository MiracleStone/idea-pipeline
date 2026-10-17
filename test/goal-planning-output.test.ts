import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { compileWorkflowPlan, type JsonValue, WorkflowRegistry } from '@nomi-ai/workflow';
import { FileWorkflowStore } from '@nomi-ai/workflow/node';
import { createGoalPlanningOutput, readGoalPlanningRecord } from '../src/observability/goalPlanningOutput';
import { readConsoleNodeOutput, readConsoleRun } from '../src/console/readRun';

test('real planning invocation is visible before a plan, preserves raw pagination and failed status', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-planning-output-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const options = { storeRoot: path.join(root, 'store'), runId: 'planning-test', goal: 'A goal', selection: { agent: 'codex', model: 'test-model' } };
  const recording = await createGoalPlanningOutput(options);
  let snapshot = await readConsoleRun(options);
  assert.equal(snapshot.runStatus, 'planning'); assert.equal(snapshot.nodes[0]!.path, '@planner'); assert.equal(snapshot.nodes[0]!.attempt, 0);
  const adapter = recording.wrap({ id: 'codex', run: async input => {
    input.onOutput?.({ stream: 'stdout', text: '{"raw":"原始"}\n' });
    input.onOutput?.({ stream: 'stderr', text: 'failure detail\n' });
    input.log('log detail');
    snapshot = await readConsoleRun(options); assert.equal(snapshot.nodes[0]!.attempt, 1);
    return { ok: false, summary: 'failed', exitCode: 1, durationMs: 1 };
  } });
  await adapter.run({ prompt: 'prompt', repoRoot: root, timeoutMs: 1000, attempt: 1, model: 'test-model', log: () => {} });
  await recording.finish('failed', 'planner failed');
  snapshot = await readConsoleRun(options); assert.equal(snapshot.runStatus, 'planning-failed'); assert.equal(snapshot.nodes[0]!.error, 'planner failed');
  const first = await readConsoleNodeOutput({ ...options, nodePath: '@planner', limit: 1 });
  assert.equal(first.output!.entries[0]!.event.text, '{"raw":"原始"}\n'); assert.equal(first.output!.hasMore, true); assert.equal(first.output!.complete, true);
  const second = await readConsoleNodeOutput({ ...options, nodePath: '@planner', ref: first.attempts[0]!.ref, afterSequence: first.output!.nextSequence, limit: 100 });
  assert.equal(second.output!.entries[0]!.event.text, 'failure detail\n'); assert.equal(second.output!.hasMore, false);
  await assert.rejects(readConsoleNodeOutput({ ...options, nodePath: '@planner', ref: 'o-0000000000000000.jsonl' }), /does not belong/);
});

test('planning output remains available after authoritative goal plan is saved', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-planning-retained-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const options = { storeRoot: path.join(root, 'store'), runId: 'retained', goal: 'Goal', selection: { agent: 'pi' } };
  const recorder = await createGoalPlanningOutput(options), journal = await recorder.openAttempt('pi', undefined, 100);
  journal.append({ type: 'transport.stdout', text: 'actual captured stream' }); journal.close(); await recorder.finish('completed');
  const store = new FileWorkflowStore(options.storeRoot), registry = new WorkflowRegistry(store);
  const capability = { id: 'worker', version: '1', description: 'Test worker', input: { type: 'object' as const }, output: { type: 'object' as const }, execute: async () => ({}) };
  const plan = await compileWorkflowPlan('name: retained\nversion: "1"\ninput: {type: object}\noutput: {type: object}\noutputs: {}\nnodes:\n  - {name: work, type: code, function: worker}\n', { registry, capabilities: [capability], policy: { allowedEffects: [] } });
  await store.compareAndSwap(`goal-entry/${options.runId}`, null, { formatVersion: 1, plan: plan as unknown as JsonValue });
  const snapshot = await readConsoleRun(options); assert.deepEqual(snapshot.nodes.map(node => node.path), ['@planner', 'work']);
  assert.equal(snapshot.nodes[0]!.state, 'completed'); assert.equal(snapshot.nodes[1]!.state, 'pending');
  assert.equal((await readConsoleNodeOutput({ ...options, nodePath: '@planner' })).output!.entries[0]!.event.text, 'actual captured stream');
});

test('read-only planning selection never creates a missing store and cleanup pending stays incomplete', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-planning-readonly-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const options = { storeRoot: path.join(root, 'missing'), runId: 'readonly', goal: 'Goal', selection: { agent: 'codex' } };
  await assert.rejects(readGoalPlanningRecord(options)); assert.equal(fs.existsSync(options.storeRoot), false);
  const recorder = await createGoalPlanningOutput(options);
  const adapter = recorder.wrap({ id: 'codex', run: async () => ({ ok: false, exitCode: null, durationMs: 1, summary: 'pending cleanup', cleanupPending: true }) });
  await adapter.run({ prompt: 'prompt', repoRoot: root, timeoutMs: 1000, attempt: 1, log: () => {} });
  await recorder.finish('cancelled', 'pending cleanup');
  const output = await readConsoleNodeOutput({ ...options, nodePath: '@planner' });
  assert.equal(output.output!.complete, false); assert.equal((await readConsoleRun(options)).runStatus, 'planning-cancelled');
});
