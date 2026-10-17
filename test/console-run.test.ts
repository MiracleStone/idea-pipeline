import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { stringify } from 'yaml';
import { compileWorkflowPlan, contentHash, executeWorkflowPlan, WorkflowRegistry, type JsonValue, type WorkflowCapability } from '@nomi-ai/workflow';
import { FileWorkflowStore } from '@nomi-ai/workflow/node';
import { readConsoleNodeOutput, readConsoleRun } from '../src/console/readRun';

function fixture(t: TestContext) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-console-read-'));
  t.after(() => { assert.equal(path.dirname(directory), os.tmpdir()); fs.rmSync(directory, { recursive: true, force: true }); });
  const storeRoot = path.join(directory, 'store'), store = new FileWorkflowStore(storeRoot), registry = new WorkflowRegistry(store);
  const capability: WorkflowCapability = { id: 'worker', version: '1', description: 'Run trusted local worker {"agent":"codex","model":"fixture"} with central scheduler coordination', input: { type: 'object' }, output: { type: 'object' }, execute: async () => ({ summary: 'done' }) };
  return { directory, storeRoot, store, registry, capability };
}
function yaml(name: string, nodes: object[], outputs: object = {}) { return stringify({ name, version: '1', description: `${name} display title`, input: { type: 'object' }, output: { type: 'object' }, outputs, nodes }); }
async function seed(t: TestContext, kind: 'goal' | 'workflow', runId: string) {
  const f = fixture(t), plan = await compileWorkflowPlan(yaml('root', [
    { name: 'a', type: 'code', function: 'worker', inputs: { task: { value: 'Implement A' } }, retry: { attempts: 1, backoff_ms: [0] } },
    { name: 'b', type: 'code', function: 'worker', depends_on: ['a'] },
  ]), { registry: f.registry, capabilities: [f.capability], policy: { allowedEffects: [] } });
  await f.store.compareAndSwap(kind === 'goal' ? `goal-entry/${runId}` : `workflow-entry/${contentHash(runId).slice(7)}`, null, { formatVersion: 1, plan: plan as unknown as JsonValue });
  return { ...f, plan, runId };
}

test('console reads planned and active goal states then failed retry and messages without invoking capabilities', async t => {
  const f = await seed(t, 'goal', 'goal-state');
  let snapshot = await readConsoleRun(f); assert.equal(snapshot.kind, 'goal'); assert.equal(snapshot.runStatus, 'planned'); assert.equal(snapshot.nodes[0]!.state, 'pending'); assert.equal(snapshot.nodes[0]!.agent, 'codex'); assert.equal(snapshot.nodes[0]!.model, 'fixture'); assert.equal(snapshot.nodes[0]!.task, 'Implement A');
  let release!: () => void, started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; }), barrier = new Promise<void>(resolve => { release = resolve; });
  const worker = { ...f.capability, execute: async () => { started(); await barrier; throw new Error('fixture failed'); } };
  const running = executeWorkflowPlan({ plan: f.plan, store: f.store, runId: f.runId, input: {}, capabilities: [worker] });
  const rejection = assert.rejects(running, /failed/);
  await ready; snapshot = await readConsoleRun(f); assert.equal(snapshot.runStatus, 'running'); assert.equal(snapshot.nodes[0]!.state, 'running');
  release(); await rejection;
  await f.store.compareAndSwap(`coordination/${f.runId}`, null, { formatVersion: 1, runId: f.runId, tasks: {}, messages: [{ sequence: 1, from: 'a', to: 'b', body: 'review request', type: 'request', at: Date.now(), secretExtra: 'must not expose' }] });
  snapshot = await readConsoleRun(f); assert.equal(snapshot.runStatus, 'failed'); assert.equal(snapshot.nodes[0]!.attempt, 2); assert.equal(snapshot.nodes[0]!.state, 'failed'); assert.equal(snapshot.nodes[1]!.state, 'skipped');
  assert(snapshot.events.some(event => event.type === 'node_attempt_failed')); assert.equal(snapshot.messages[0]!.body, 'review request'); assert(!Object.hasOwn(snapshot.messages[0]!, 'secretExtra'));
});

test('generic nested workflows flatten true runtime paths and preserve outer dependency ordering', async t => {
  const f = fixture(t), runId = 'nested';
  await f.registry.register(yaml('child', [{ name: 'first', type: 'code', function: 'worker' }, { name: 'last', type: 'code', function: 'worker', depends_on: ['first'] }]));
  const plan = await compileWorkflowPlan(yaml('parent', [
    { name: 'prepare', type: 'code', function: 'worker' },
    { name: 'group', type: 'sub-workflow', depends_on: ['prepare'], subworkflow: { source: 'named', name: 'child', version: '1' } },
    { name: 'done', type: 'code', function: 'worker', depends_on: ['group'] },
  ]), { registry: f.registry, capabilities: [f.capability], policy: { allowedEffects: [] } });
  await f.store.compareAndSwap(`workflow-entry/${contentHash(runId).slice(7)}`, null, { formatVersion: 1, plan: plan as unknown as JsonValue });
  const options = { ...f, runId };
  assert.equal((await readConsoleNodeOutput({ ...options, nodePath: 'group/first' })).unavailable, 'not-started');
  await executeWorkflowPlan({ plan, store: f.store, runId, input: {}, capabilities: [f.capability] });
  const snapshot = await readConsoleRun(options); assert.equal(snapshot.kind, 'workflow'); assert.equal(snapshot.runStatus, 'succeeded');
  assert.deepEqual(snapshot.nodes.map(node => node.path), ['prepare', 'group', 'group/first', 'group/last', 'done']);
  assert.deepEqual(snapshot.nodes.find(node => node.path === 'group/first')!.dependencies, ['prepare']); assert.deepEqual(snapshot.nodes.find(node => node.path === 'group/last')!.dependencies, ['group/first']);
  assert.equal((await readConsoleNodeOutput({ ...options, nodePath: 'group/first' })).unavailable, 'not-recorded');
  await assert.rejects(readConsoleNodeOutput({ ...options, nodePath: 'group/missing' }), /Unknown/);
});

test('console rejects missing, linked, corrupt and mismatched stores without creating directories', async t => {
  const f = await seed(t, 'workflow', 'validation');
  const missing = path.join(f.directory, 'missing'); await assert.rejects(readConsoleRun({ storeRoot: missing, runId: f.runId })); assert(!fs.existsSync(missing));
  const empty = path.join(f.directory, 'empty'); fs.mkdirSync(empty); await assert.rejects(readConsoleRun({ storeRoot: empty, runId: f.runId })); assert.deepEqual(fs.readdirSync(empty), []);
  await assert.rejects(readConsoleRun({ ...f, runId: '../invalid' }), /Invalid/);
  const linked = path.join(f.directory, 'linked'); fs.symlinkSync(f.storeRoot, linked, process.platform === 'win32' ? 'junction' : 'dir'); await assert.rejects(readConsoleRun({ ...f, storeRoot: linked }), /links/);
  await f.store.compareAndSwap(`runs/${f.runId}`, null, { formatVersion: 1, id: 'other', plan: f.plan as unknown as JsonValue, status: 'running', nodes: {}, events: [] });
  await assert.rejects(readConsoleRun(f), /Corrupt console run/);
  const entryKey = `workflow-entry/${contentHash(f.runId).slice(7)}`, entry = (await f.store.read(entryKey))!;
  const corrupted = structuredClone(f.plan); corrupted.workflows[corrupted.root]!.definition.nodes[0]!.brief = 'tampered';
  await f.store.compareAndSwap(entryKey, entry.revision, { formatVersion: 1, plan: corrupted as unknown as JsonValue });
  await assert.rejects(readConsoleRun(f), /hash mismatch/);
});

test('latest opened session determines active selection and cancellation preserves failed and skipped terminals', async t => {
  const f = await seed(t, 'goal', 'selection');
  await f.store.compareAndSwap(`runs/${f.runId}`, null, { formatVersion: 1, id: f.runId, plan: f.plan as unknown as JsonValue, input: {}, status: 'running', createdAt: 1, updatedAt: 2,
    nodes: { a: { status: 'running', attempt: 2, inputHash: 'hash', startedAt: 1 } }, events: [
      { sequence: 1, type: 'capability_event', nodePath: 'a', at: 1, data: { type: 'agent.output.opened', agent: 'first-agent', model: 'first-model', attempt: 1, ref: 'o-0000000000000001.jsonl' } },
      { sequence: 2, type: 'capability_event', nodePath: 'a', at: 2, data: { type: 'agent.output.opened', agent: 'actual-agent', model: 'actual-model', attempt: 2, ref: 'o-0000000000000002.jsonl' } },
    ] });
  let snapshot = await readConsoleRun(f); assert.equal(snapshot.nodes[0]!.agent, 'actual-agent'); assert.equal(snapshot.nodes[0]!.model, 'actual-model');
  const saved = (await f.store.read(`runs/${f.runId}`))!;
  const record = saved.value as Record<string, JsonValue>; record.status = 'cancelled'; record.nodes = { a: { status: 'failed', attempt: 2, inputHash: 'hash', error: 'failed before cancel' }, b: { status: 'skipped', attempt: 0, inputHash: 'hash' } };
  await f.store.compareAndSwap(`runs/${f.runId}`, saved.revision, record);
  snapshot = await readConsoleRun(f); assert.equal(snapshot.nodes[0]!.state, 'failed'); assert.equal(snapshot.nodes[1]!.state, 'skipped');
  record.nodes = { a: { status: 'running', attempt: 2, inputHash: 'hash' } };
  const cancelled = (await f.store.read(`runs/${f.runId}`))!; await f.store.compareAndSwap(`runs/${f.runId}`, cancelled.revision, record);
  snapshot = await readConsoleRun(f); assert.equal(snapshot.nodes[0]!.state, 'cancelled'); assert.equal(snapshot.nodes[1]!.state, 'cancelled');
});
