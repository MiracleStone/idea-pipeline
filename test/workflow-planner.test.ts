import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { stringify } from 'yaml';
import { MemoryWorkflowStore, RemoteCliTemplateRegistry, WorkflowRegistry, type WorkflowCapability } from '@nomi-ai/workflow';

import type { AgentAdapter } from '../src/agentAdapter';
import { createAgentWorkflowPlanner, runAgentPlannedWorkflow } from '../src/workflowPlanner';

const schema = { type: 'object' as const, properties: { text: { type: 'string' as const } }, required: ['text'], additionalProperties: false };
const child = stringify({ name: 'format', version: '1', description: 'Format text', input: schema, output: schema,
  outputs: { text: { node: 'format' } }, nodes: [{ name: 'format', type: 'code', function: 'uppercase', inputs: { text: { input: 'text' } } }] });
const parent = stringify({ name: 'task', version: '1', description: 'Reuse the formatter', input: schema, output: schema,
  outputs: { text: { node: 'reuse', path: ['text'] } }, nodes: [{ name: 'reuse', type: 'sub-workflow',
    subworkflow: { source: 'named', name: 'format', version: '1' }, inputs: { text: { input: 'text' } } }] });

test('agent adapter generates isolated YAML, reuses a nested definition, then executes the saved locked plan', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-planner-'));
  try {
    const store = new MemoryWorkflowStore();
    const registry = new WorkflowRegistry(store);
    await registry.register(child, { activate: true });
    let calls = 0;
    const plannerDirectories = new Set<string>();
    const adapter: AgentAdapter = { id: 'mock', run: async (input) => {
      const request = JSON.parse(fs.readFileSync(path.join(input.repoRoot, 'request.json'), 'utf8'));
      assert.equal(calls, 0, 'business capabilities must wait for planning');
      assert.ok(request.workflows.some((entry: { definition: { name: string } }) => entry.definition.name === 'format'));
      assert.deepEqual(request.policy.allowedEffects, []);
      assert.equal('execute' in request.capabilities[0], false);
      plannerDirectories.add(input.repoRoot);
      fs.writeFileSync(path.join(input.repoRoot, 'proposal.json'), JSON.stringify({ yaml: parent, rationale: 'Reuse format@1' }));
      return { ok: true, exitCode: 0, durationMs: 1, summary: 'planned' };
    } };
    const capability: WorkflowCapability = { id: 'uppercase', version: '1', description: 'Uppercase text', input: schema, output: { type: 'string' },
      execute: async (input) => {
        calls++;
        assert.equal((await registry.resolve('task', '1')).definition.name, 'task');
        return String(input.text).toUpperCase();
      } };
    const planner = createAgentWorkflowPlanner({ adapter, directory, timeoutMs: 1000 });
    const result = await runAgentPlannedWorkflow({ task: 'format text', input: { text: 'hello' }, planner, registry,
      capabilities: [capability], policy: { allowedEffects: [] }, runId: 'one' });
    assert.deepEqual(result.run.output, { text: 'HELLO' });
    assert.equal(result.run.nodes['reuse/format']?.status, 'completed');
    assert.equal(await store.getArtifact(result.plan.workflows[result.plan.root]!.yamlRef), parent);
    assert.equal(fs.readFileSync(path.join([...plannerDirectories][0]!, 'workflow.yaml'), 'utf8'), parent);
    assert.equal(calls, 1);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('concurrent planner requests isolate artifacts and malformed output is repaired before any execution', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-planner-repair-'));
  try {
    const registry = new WorkflowRegistry(new MemoryWorkflowStore());
    let calls = 0;
    let proposals = 0;
    const directories = new Set<string>();
    const adapter: AgentAdapter = { id: 'mock', run: async (input) => {
      directories.add(input.repoRoot);
      const request = JSON.parse(fs.readFileSync(path.join(input.repoRoot, 'request.json'), 'utf8'));
      const attempt = ++proposals;
      if (attempt === 1) fs.writeFileSync(path.join(input.repoRoot, 'proposal.json'), '{invalid');
      else {
        assert.ok(request.diagnostics.length);
        fs.writeFileSync(path.join(input.repoRoot, 'proposal.json'), JSON.stringify({ yaml: child, rationale: 'fixed' }));
      }
      return { ok: true, exitCode: 0, durationMs: 1, summary: 'proposed' };
    } };
    const planner = createAgentWorkflowPlanner({ adapter, directory, timeoutMs: 1000 });
    const result = await runAgentPlannedWorkflow({ task: 'format', input: { text: 'hello' }, planner, registry, runId: 'repaired',
      capabilities: [{ id: 'uppercase', version: '1', description: 'Format', input: schema, output: { type: 'string' },
        execute: async (input) => { calls++; return input.text!; } }], policy: { allowedEffects: [] } });
    assert.equal(result.attempts, 2);
    assert.equal(directories.size, 2);
    assert.equal(calls, 1);
    const request = JSON.parse(fs.readFileSync(path.join([...directories][1]!, 'request.json'), 'utf8'));
    await Promise.all([planner.plan(request), planner.plan(request)]);
    assert.equal(directories.size, 4);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('a rejected plan never starts task capabilities', async () => {
  const registry = new WorkflowRegistry(new MemoryWorkflowStore());
  let calls = 0;
  await assert.rejects(runAgentPlannedWorkflow({ task: 'format', input: { text: 'hello' }, registry, runId: 'rejected',
    planner: { plan: async () => ({ yaml: child, rationale: 'unauthorized' }) }, policy: { allowedEffects: [] },
    capabilities: [{ id: 'uppercase', version: '1', description: 'Write', input: schema, output: { type: 'string' }, effects: ['write'],
      execute: async () => { calls++; return ''; } }],
  }), /unauthorized effect/);
  assert.equal(calls, 0);
});

test('agent planning receives a dedicated remote-cli catalog and executes a locked template mapping', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-remote-cli-planner-'));
  try {
    const store = new MemoryWorkflowStore();
    const registry = new WorkflowRegistry(store);
    const remoteCliTemplates = new RemoteCliTemplateRegistry(store);
    await remoteCliTemplates.register(stringify({ type: 'remote-cli', name: 'team-cli', version: '1', description: 'Run the team CLI',
      input: schema, inputs: { command: { value: 'team-agent' }, args: { value: ['--once'] }, stdin: { input: 'text' } } }));
    const yaml = stringify({ name: 'remote-task', version: '1', description: 'Run a remote CLI template', input: schema, output: schema,
      outputs: { text: { node: 'invoke', path: ['text'] } }, nodes: [{ name: 'invoke', type: 'remote-cli',
        template: { name: 'team-cli', version: '1' }, inputs: { text: { input: 'text' } } }] });
    let calls = 0;
    const capability: WorkflowCapability = { id: 'remote-cli', nodeType: 'remote-cli', version: '1', description: 'Remote execution',
      input: { type: 'object', required: ['command', 'args', 'stdin'], additionalProperties: false,
        properties: { command: { type: 'string' }, args: { type: 'array', items: { type: 'string' } }, stdin: { type: 'string' } } },
      output: schema, effects: ['remote-command'], execute: async (input) => {
        calls++;
        assert.deepEqual(input, { command: 'team-agent', args: ['--once'], stdin: 'hello' });
        return { text: 'remote result' };
      } };
    const planner = createAgentWorkflowPlanner({ directory, timeoutMs: 1000, adapter: { id: 'mock', run: async (input) => {
      const request = JSON.parse(fs.readFileSync(path.join(input.repoRoot, 'request.json'), 'utf8'));
      assert.equal(calls, 0);
      assert.equal(request.workflows.length, 0);
      assert.equal(request.remoteCliTemplates[0].definition.name, 'team-cli');
      assert.equal(request.capabilities[0].nodeType, 'remote-cli');
      assert.match(input.prompt, /dedicated remoteCliTemplates catalog/);
      fs.writeFileSync(path.join(input.repoRoot, 'proposal.json'), JSON.stringify({ yaml, rationale: 'Use team-cli@1' }));
      return { ok: true, exitCode: 0, durationMs: 1, summary: 'planned' };
    } } });
    const result = await runAgentPlannedWorkflow({ task: 'Run team CLI', input: { text: 'hello' }, registry, remoteCliTemplates,
      planner, capabilities: [capability], policy: { allowedEffects: ['remote-command'] }, runId: 'remote-template' });
    assert.equal(result.run.status, 'succeeded');
    assert.deepEqual(result.run.output, { text: 'remote result' });
    const locked = result.plan.workflows[result.plan.root]!;
    assert.deepEqual(locked.children, {});
    assert.equal(locked.remoteCliTemplates?.invoke?.definition.name, 'team-cli');
    assert.equal(calls, 1);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('planner selection resolves a logical CLI agent and preserves its model and planning stage', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-selected-planner-'));
  try {
    const planner = createAgentWorkflowPlanner({ selection: { agent: 'team-cli', model: 'team-model' }, directory, timeoutMs: 1234,
      adapterFor: (id) => ({ id, run: async (input) => {
        assert.equal(input.stage, 'planning');
        assert.equal(input.model, 'team-model');
        assert.equal(input.timeoutMs, 1234);
        fs.writeFileSync(path.join(input.repoRoot, 'proposal.json'), JSON.stringify({ yaml: child, rationale: 'Selected planner' }));
        return { ok: true, exitCode: 0, durationMs: 1, summary: 'planned' };
      } }),
    });
    const result = await planner.plan({ task: 'format', input: { text: 'hello' }, constraints: [], policy: { allowedEffects: [] },
      capabilities: [], workflows: [], diagnostics: [] });
    assert.equal(result.yaml, child);
    assert.throws(() => createAgentWorkflowPlanner({ selection: { agent: '../codex' }, directory, timeoutMs: 1000 }), /logical agent/);
    assert.doesNotThrow(() => createAgentWorkflowPlanner({ selection: { agent: 'remote-only-agent' }, directory, timeoutMs: 1000 }));
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
