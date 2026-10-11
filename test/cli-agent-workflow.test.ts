import assert from 'node:assert/strict';
import test from 'node:test';
import { stringify } from 'yaml';
import { compileWorkflowPlan, executeWorkflowPlan, MemoryWorkflowStore, WorkflowRegistry, type CapabilityExecutionContext, type JsonObject } from '@nomi-ai/workflow';

import type { AgentAdapter, AgentRunInput } from '../src/agentAdapter';
import { createCliAgentWorkflowCapability } from '../src/cliAgentWorkflow';

function executionContext(events: JsonObject[] = []): CapabilityExecutionContext {
  return { runId: 'test', nodePath: 'task', attempt: 2, operationId: 'test/task', emit: (event) => { events.push(event); } };
}

const taskInput = { agent: 'team-cli', model: 'team-model', prompt: { template: 'implementation', instructions: 'Implement the requested task', checks: 'Verify the result' },
  tools: ['read', 'edit'], produces: ['result.json'] };

test('CLI workflow runner preserves logical selection and forwards only caller-owned execution options', async () => {
  const events: JsonObject[] = [];
  let invocation: AgentRunInput | undefined;
  const capability = createCliAgentWorkflowCapability({ repoRoot: '.', timeoutMs: 1234, stage: 'dispatch', allowedAgents: ['team-cli'],
    adapterFor: (id) => ({ id, run: async (input) => {
      invocation = input;
      input.log('A real fixture log');
      input.onProgress?.({ requestId: 'request', target: 'peer', sequence: 1, at: 10, elapsedMs: 5, state: 'running', message: 'Fixture is running' });
      return { ok: true, exitCode: 0, durationMs: 25, summary: 'Fixture completed', usage: { inputTokens: 7, outputTokens: 3 } };
    } }),
  });
  const result = await capability.execute(taskInput, executionContext(events));
  assert.equal(invocation!.model, 'team-model');
  assert.equal(invocation!.timeoutMs, 1234);
  assert.equal(invocation!.stage, 'dispatch');
  assert.equal(invocation!.attempt, 2);
  assert.equal(invocation!.env, undefined);
  assert.match(invocation!.prompt, /Implement the requested task/);
  assert.match(invocation!.prompt, /Verify the result/);
  assert.match(invocation!.prompt, /result\.json/);
  assert.deepEqual(result, { agent: 'team-cli', model: 'team-model', ok: true, exitCode: 0, durationMs: 25, summary: 'Fixture completed', usage: { inputTokens: 7, outputTokens: 3 } });
  assert.deepEqual(events.map((event) => event.type), ['agent.log', 'agent.progress']);
  assert.equal(events[1]!.sequence, 1);
  assert.deepEqual(capability.effects, ['filesystem.write', 'model.invoke']);
});

test('runner rejects disallowed ids, shell/env fields and unsafe model values before invocation', async () => {
  let calls = 0;
  const capability = createCliAgentWorkflowCapability({ repoRoot: '.', timeoutMs: 100, allowedAgents: ['team-cli'],
    adapterFor: (id) => ({ id, run: async () => { calls++; return { ok: true, exitCode: 0, durationMs: 1, summary: 'done' }; } }),
  });
  for (const value of [
    { ...taskInput, agent: 'codex' }, { ...taskInput, agent: '../team-cli' },
    { ...taskInput, command: 'other' }, { ...taskInput, env: { OPENAI_API_KEY: 'value' } },
    { ...taskInput, repoRoot: '/other' }, { ...taskInput, stage: 'planning' },
    { ...taskInput, model: '--other-option' }, { ...taskInput, prompt: { template: 'task', command: 'other' } },
  ]) await assert.rejects(capability.execute(value, executionContext()), /CLI agent input|Agent model/);
  assert.equal(calls, 0);
});

test('runner leaves absent stage local, preserves missing usage, and fails cancelled or incomplete backends', async () => {
  let seen: AgentRunInput | undefined;
  const adapter: AgentAdapter = { id: 'team-cli', run: async (input) => {
    seen = input;
    return { ok: true, exitCode: 0, durationMs: 1, summary: 'done' };
  } };
  const capability = createCliAgentWorkflowCapability({ repoRoot: '.', timeoutMs: 100, allowedAgents: ['team-cli'], adapterFor: () => adapter });
  const result = await capability.execute(taskInput, executionContext()) as JsonObject;
  assert.equal(seen!.stage, undefined);
  assert.equal('usage' in result, false);
  adapter.run = async () => ({ ok: false, exitCode: 1, durationMs: 1, summary: 'failed' });
  await assert.rejects(capability.execute(taskInput, executionContext()), /failed/);
  adapter.run = async () => ({ ok: true, exitCode: 0, durationMs: 1, summary: 'still alive', cleanupPending: true });
  await assert.rejects(capability.execute(taskInput, executionContext()), /still alive/);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(capability.execute(taskInput, { ...executionContext(), signal: controller.signal }), /abort/i);
});

test('portable workflow locks agent/model bindings and dispatches distinct agents through one capability', async () => {
  const invoked: string[] = [];
  const capability = createCliAgentWorkflowCapability({ repoRoot: '.', timeoutMs: 100, allowedAgents: ['claude-code', 'pi'],
    adapterFor: (id) => ({ id, run: async (input) => {
      invoked.push(`${id}:${input.model}`);
      input.log(`Executed ${id}`);
      return { ok: true, exitCode: 0, durationMs: 1, summary: id };
    } }),
  });
  const store = new MemoryWorkflowStore(), registry = new WorkflowRegistry(store);
  const source = (agent = 'claude-code', model = 'selected-model') => stringify({
    name: 'cli-selection', version: '1', description: 'Select CLI agents per workflow node',
    input: { type: 'object', additionalProperties: false }, output: { type: 'object' },
    outputs: { first: { node: 'first' }, second: { node: 'second' } },
    nodes: [
      { name: 'first', type: 'llm', runner: 'cli-agent', prompt: { template: 'plan', instructions: 'Plan the task' }, tools: [],
        inputs: { agent: { value: agent }, model: { value: model } } },
      { name: 'second', type: 'llm', runner: 'cli-agent', depends_on: ['first'], prompt: { template: 'implement', instructions: 'Implement the task' }, tools: [],
        inputs: { agent: { value: 'pi' } } },
    ],
  });
  const context = { registry, capabilities: [capability], policy: { allowedEffects: capability.effects! } };
  const plan = await compileWorkflowPlan(source(), context);
  assert.notEqual((await compileWorkflowPlan(source('pi'), context)).hash, plan.hash);
  assert.notEqual((await compileWorkflowPlan(source('claude-code', 'other-model'), context)).hash, plan.hash);
  await assert.rejects(compileWorkflowPlan(source('codex'), context), /enum/);
  await assert.rejects(compileWorkflowPlan(source(), { ...context, policy: { allowedEffects: [] } }), /unauthorized effect/);
  assert.equal(invoked.length, 0);
  const result = await executeWorkflowPlan({ plan, store, input: {}, capabilities: [capability], runId: 'selected-agents' });
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(invoked, ['claude-code:selected-model', 'pi:undefined']);
  assert.equal(result.events.filter((event) => event.type === 'capability_event').length, 2);
});
