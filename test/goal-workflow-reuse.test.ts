import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { stringify } from 'yaml';
import { compileWorkflowPlan, contentHash, MemoryWorkflowStore, parseWorkflowDefinition, WorkflowRegistry, type WorkflowCapability, type WorkflowRunRecord } from '@nomi-ai/workflow';
import { parseGoalConfiguration } from '../src/goal/configuration';
import { compileReusableWorkflow, composeReusableWorkflows, loadReusableWorkflows, reviewReusableWorkflow } from '../src/goal/reuseWorkflow';

function fixture(t: TestContext) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-workflow-reuse-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const configuration = parseGoalConfiguration({ repoRoot: folder, planner: { agent: 'codex' }, agents: { worker: { agent: 'codex' } }, verifier: 'worker', allowedWritePaths: ['.'] });
  const capabilities: WorkflowCapability[] = ['worker', 'goal-verify'].map(id => ({ id, version: '1', description: id,
    input: { type: 'object', additionalProperties: true }, output: { type: 'object', additionalProperties: true }, execute: async () => ({ verified: true }) }));
  const policy = { allowedEffects: [], requiredCapabilities: ['goal-verify'], maxNodes: 128, maxDepth: 1 };
  const registry = new WorkflowRegistry(new MemoryWorkflowStore());
  const write = (name: string, scope: string, redundant = false) => {
    const file = path.join(folder, `${name}.yaml`);
    fs.writeFileSync(file, stringify({ name, version: '1', description: 'Reusable fixture', input: { type: 'object', additionalProperties: true }, output: { type: 'object', additionalProperties: true }, outputs: { result: { node: 'check' } },
      nodes: [ { name: 'a', type: 'code', function: 'worker', inputs: { task: { value: 'Write and check A' }, writeScope: { value: [scope] }, readOnly: { value: false } } },
        { name: 'b', type: 'code', function: 'worker', depends_on: ['a'], inputs: { task: { value: 'Check A' }, writeScope: { value: [] }, readOnly: { value: true }, context: { node: 'a' } } },
        { name: 'check', type: 'code', function: 'goal-verify', depends_on: redundant ? ['a', 'b'] : ['b'], inputs: { task: { value: 'Verify all artifacts' }, writeScope: { value: [] }, readOnly: { value: true } } } ] }));
    return file;
  };
  return { folder, configuration, capabilities, policy, registry, write };
}

test('reuse compiles exact source without a planner, composes every file and orders only cross-file write conflicts', async t => {
  const f = fixture(t), a = f.write('first', 'a.txt'), b = f.write('second', 'b.txt');
  const sources = loadReusableWorkflows([a, b], f.configuration);
  const result = await compileReusableWorkflow({ ...f, sources });
  const nodes = result.source.definition.nodes;
  assert.equal(nodes.length, 7); assert.equal(nodes.filter(node => node.function === 'goal-verify').length, 1);
  assert.deepEqual(nodes.find(node => node.name === 'w2-a')!.depends_on, []);
  assert.deepEqual(nodes.find(node => node.name === 'w2-b')!.inputs!.context, { node: 'w2-a' });
  assert.equal(nodes.find(node => node.name === 'w1-check')!.function, 'worker');
  const overlap = loadReusableWorkflows([a, f.write('overlap', 'a.txt')], f.configuration);
  assert(composeReusableWorkflows(overlap, f.configuration).definition.nodes.find(node => node.name === 'w2-a')!.depends_on!.includes('w1-a'));
  const single = await compileReusableWorkflow({ ...f, sources: [sources[0]!] });
  assert.equal(single.yaml, fs.readFileSync(a, 'utf8'));
});

test('terminal failed run produces evidence and a validated next revision without overwriting source; source edits invalidate latest', async t => {
  const f = fixture(t), file = f.write('reviewable', 'a.txt', true), original = fs.readFileSync(file, 'utf8');
  const sources = loadReusableWorkflows([file], f.configuration), compiled = await compileReusableWorkflow({ ...f, sources });
  const run: WorkflowRunRecord = { formatVersion: 1, id: 'failure', plan: compiled.plan, input: {}, status: 'failed', createdAt: 1, updatedAt: 7,
    nodes: { a: { status: 'failed', attempt: 2, inputHash: 'fixture', error: 'provider auth rejected', startedAt: 1, completedAt: 5 }, check: { status: 'skipped', attempt: 0, inputHash: 'fixture' } },
    events: [{ sequence: 1, type: 'node_started', nodePath: 'a', at: 1 }, { sequence: 2, type: 'node_failed', nodePath: 'a', at: 5 }] };
  const reviewed = await reviewReusableWorkflow({ ...f, directory: f.folder, run, source: compiled.source, sources });
  assert(reviewed.review.findings.some(value => value.includes('provider auth rejected')));
  assert(reviewed.review.findings.some(value => value.includes('verification did not complete')));
  assert.equal(reviewed.review.candidate!.executionVerified, false);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  const next = await compileReusableWorkflow({ ...f, sources });
  assert.equal(next.source.definition.version, reviewed.review.candidate!.version);
  assert.deepEqual(next.source.definition.nodes.find(node => node.name === 'check')!.depends_on, ['b']);
  const again = await reviewReusableWorkflow({ ...f, directory: f.folder, run, source: compiled.source, sources });
  assert.deepEqual(again.review, reviewed.review);
  fs.writeFileSync(file, original.replace('Write and check A', 'Write and check revised A'));
  const edited = await compileReusableWorkflow({ ...f, sources: loadReusableWorkflows([file], f.configuration) });
  assert.equal(edited.source.definition.version, '1');
});

test('invalid optimizer proposals preserve failure review without publishing a candidate', async t => {
  const f = fixture(t), sources = loadReusableWorkflows([f.write('invalid-review', 'a.txt')], f.configuration);
  const compiled = await compileReusableWorkflow({ ...f, sources });
  const run: WorkflowRunRecord = { formatVersion: 1, id: 'cancelled', plan: compiled.plan, input: {}, status: 'cancelled', nodes: {}, events: [], createdAt: 1, updatedAt: 2 };
  const reviewed = await reviewReusableWorkflow({ ...f, directory: f.folder, run, source: compiled.source, sources,
    planner: { plan: async () => ({ yaml: 'invalid: true', rationale: 'Invalid' }) } });
  assert(reviewed.review.candidateError); assert.equal(reviewed.review.candidate, undefined);
  assert.equal(reviewed.review.status, 'cancelled'); assert(fs.existsSync(reviewed.reviewFile));
});

test('an approved editor revision advances its selected latest lineage and a slow older base cannot roll it back', async t => {
  const f = fixture(t), sources = loadReusableWorkflows([f.write('lineage', 'a.txt', true)], f.configuration);
  const first = await compileReusableWorkflow({ ...f, sources });
  const record = (id: string, plan = first.plan): WorkflowRunRecord => ({ formatVersion: 1, id, plan, input: {}, status: 'failed', nodes: {}, events: [], createdAt: 1, updatedAt: 2 });
  await reviewReusableWorkflow({ ...f, directory: f.folder, source: first.source, sources, run: record('first') });
  const selected = await compileReusableWorkflow({ ...f, sources });
  assert.notEqual(selected.source.hash, first.source.hash);
  const editedDefinition = parseWorkflowDefinition(selected.yaml);
  editedDefinition.nodes[0]!.inputs!.task = { value: 'Operator approved improved task description' };
  editedDefinition.nodes.find(node => node.name === 'check')!.depends_on = ['a', 'b'];
  const editedYaml = stringify(editedDefinition);
  const editedPlan = await compileWorkflowPlan(editedYaml, { registry: f.registry, capabilities: f.capabilities, policy: f.policy });
  const editedSource = { ...selected.source, yaml: editedYaml, hash: contentHash(editedYaml), definition: editedDefinition };
  const revised = await reviewReusableWorkflow({ ...f, directory: f.folder, sources, source: editedSource,
    baseSourceHash: selected.source.hash, run: record('edited', editedPlan) });
  assert(revised.review.candidate);
  const next = await compileReusableWorkflow({ ...f, sources });
  assert.equal(next.source.hash, revised.review.candidate.hash);
  assert.equal((next.source.definition.nodes[0]!.inputs!.task as { value: string }).value, 'Operator approved improved task description');
  const slow = await reviewReusableWorkflow({ ...f, directory: f.folder, sources, source: first.source,
    baseSourceHash: first.source.hash, run: record('slow-original') });
  assert(slow.review.candidate, 'the old review retains its independent candidate evidence');
  assert.equal((await compileReusableWorkflow({ ...f, sources })).source.hash, next.source.hash, 'the old base must not replace latest');
});

test('the real review regression that drops goal from a closed input schema is rejected without advancing latest', async t => {
  const f = fixture(t), sources = loadReusableWorkflows([f.write('goal-contract', 'a.txt', true)], f.configuration);
  const first = await compileReusableWorkflow({ ...f, sources });
  const record = (id: string, plan = first.plan): WorkflowRunRecord => ({ formatVersion: 1, id, plan,
    input: { goal: 'The authorized repeated goal' }, status: 'failed', nodes: {}, events: [], createdAt: 1, updatedAt: 2 });
  await reviewReusableWorkflow({ ...f, directory: f.folder, sources, source: first.source, run: record('baseline') });
  const baseline = await compileReusableWorkflow({ ...f, sources });
  const bad = parseWorkflowDefinition(baseline.yaml);
  bad.input = { type: 'object', properties: {}, required: [], additionalProperties: false };
  const rejected = await reviewReusableWorkflow({ ...f, directory: f.folder, sources, source: baseline.source,
    run: record('model-dropped-goal', baseline.plan), planner: { plan: async request => {
      assert(request.constraints.some(constraint => constraint.includes('schemas are caller contracts')));
      return { yaml: stringify(bad), rationale: 'Remove input.goal because no task directly consumes it' };
    } } });
  assert.match(rejected.review.candidateError!, /goal.*additional property is not allowed/);
  assert.equal(rejected.review.candidate, undefined);
  assert.equal((await compileReusableWorkflow({ ...f, sources })).source.hash, baseline.source.hash);
  assert(fs.existsSync(rejected.reviewFile), 'the rejected real model proposal remains recorded as a review error');
});

test('review protects coordination, per-attempt reports, verification and nonredundant ordering', async t => {
  const f = fixture(t), file = f.write('coordination-contract', 'a.txt', true);
  const definition = parseWorkflowDefinition(fs.readFileSync(file, 'utf8'));
  (definition.nodes[0]!.inputs!.task as { value: string }).value = 'Run coordinator status, send b started, inbox once; write .nomi-task-result.json.';
  delete definition.nodes[1]!.inputs!.context;
  fs.writeFileSync(file, stringify(definition));
  const sources = loadReusableWorkflows([file], f.configuration), compiled = await compileReusableWorkflow({ ...f, sources });
  const run = (id: string): WorkflowRunRecord => ({ formatVersion: 1, id, plan: compiled.plan, input: {}, status: 'succeeded', nodes: {}, events: [], createdAt: 1, updatedAt: 2 });
  for (const [id, mutate] of [
    ['drop-coordination', (next: typeof definition) => { (next.nodes[0]!.inputs!.task as { value: string }).value = 'Write A; do not send messages or write the shared result report.'; }],
    ['drop-verification', (next: typeof definition) => { (next.nodes[2]!.inputs!.task as { value: string }).value = 'Trust worker summaries.'; }],
    ['change-context', (next: typeof definition) => { next.nodes[1]!.inputs!.context = { value: {} }; }],
    ['remove-order', (next: typeof definition) => { next.nodes[1]!.depends_on = []; }],
  ] as const) {
    const bad = structuredClone(definition); mutate(bad);
    const rejected = await reviewReusableWorkflow({ ...f, directory: f.folder, sources, source: compiled.source, run: run(id), planner: { plan: async request => {
      assert(request.constraints.some(c => c.includes('private to that attempt')));
      assert(request.constraints.some(c => c.includes('coordinator status/send/inbox')));
      return { yaml: stringify(bad), rationale: 'Simplify the task' };
    } } });
    assert.match(rejected.review.candidateError!, /protected task contract|task ordering/);
    assert(rejected.review.findings.some(finding => finding.includes('Simplify the task')));
    assert.equal(rejected.review.candidate, undefined);
    assert.equal((await compileReusableWorkflow({ ...f, sources })).source.hash, compiled.source.hash);
  }
  const valid = structuredClone(definition); valid.description = 'Clarified graph'; valid.nodes[2]!.depends_on = ['b']; valid.nodes.reverse();
  const accepted = await reviewReusableWorkflow({ ...f, directory: f.folder, sources, source: compiled.source, run: run('safe-redundancy'),
    planner: { plan: async () => ({ yaml: stringify(valid), rationale: 'Remove only the redundant a-to-check edge; preserve all tasks and ancestor sets.' }) } });
  assert(accepted.review.candidate); assert.equal(accepted.review.candidateError, undefined);
  assert.equal((await compileReusableWorkflow({ ...f, sources })).source.hash, accepted.review.candidate.hash);
});

test('reuse rejects a legacy published candidate that silently changed coordination instructions', async t => {
  const f = fixture(t), sources = loadReusableWorkflows([f.write('legacy-contract', 'a.txt', true)], f.configuration);
  const compiled = await compileReusableWorkflow({ ...f, sources });
  const run: WorkflowRunRecord = { formatVersion: 1, id: 'legacy', plan: compiled.plan, input: {}, status: 'succeeded', nodes: {}, events: [], createdAt: 1, updatedAt: 2 };
  const reviewed = await reviewReusableWorkflow({ ...f, directory: f.folder, sources, source: compiled.source, run });
  const next = parseWorkflowDefinition(await f.registry.store.getArtifact(reviewed.review.candidate!.yamlRef));
  (next.nodes[0]!.inputs!.task as { value: string }).value = 'Drop coordination';
  const badRef = await f.registry.store.putArtifact(stringify(next));
  const configurationKey = contentHash((await import('@nomi-ai/workflow')).canonicalJson({ files: sources.map(s => s.file), configuration: f.configuration as any })).slice(7);
  const latestKey = `goal-reuse-latest/${configurationKey}`, latest = (await f.registry.store.read(latestKey))!;
  const reviewKey = `goal-reviews/${reviewed.review.runHash.slice(7)}`, reviewDocument = (await f.registry.store.read(reviewKey))!;
  await f.registry.store.compareAndSwap(reviewKey, reviewDocument.revision, { ...reviewDocument.value as any, candidate: { ...reviewed.review.candidate!, yamlRef: badRef, hash: badRef } });
  await f.registry.store.compareAndSwap(latestKey, latest.revision, { ...latest.value as any, yamlRef: badRef });
  await assert.rejects(compileReusableWorkflow({ ...f, sources }), /protected task contract/);
});
