import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { compileWorkflowPlan, executeWorkflowPlan, MemoryWorkflowStore, RemoteCliTemplateRegistry, WorkflowRegistry,
  type CapabilityExecutionContext, type JsonObject } from '@nomi-ai/workflow';
import { parse, stringify } from 'yaml';

import { REMOTE_CLI_TEMPLATE_NAMES, loadRemoteCliTemplate, registerRemoteCliTemplates } from '../src/remoteCliTemplates';
import { runWorkspaceCommand, type CommandInvocation, type CommandRunResult } from '../src/remote/command';
import type { RemoteCommandRunInput } from '../src/remote/remoteAdapter';
import { createRemoteCliWorkflowCapability } from '../src/remoteCliWorkflow';

const target = { type: 'command' as const, command: process.execPath, args: ['fixed-helper.cjs'] };
const complete = (): CommandRunResult => ({ ok: true, exitCode: 0, durationMs: 1, summary: 'completed', stdout: '', stderr: '' });
function context(events: JsonObject[] = []): CapabilityExecutionContext {
  return { runId: 'commands', nodePath: 'invoke', attempt: 3, operationId: 'commands/invoke', emit: event => { events.push(event); } };
}

test('generic workflow capability executes literal argv/stdin, reports real output and preserves caller-owned options', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-command-workflow-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const events: JsonObject[] = [];
  let seen: RemoteCommandRunInput | undefined;
  const options = { repoRoot: directory, timeoutMs: 4000, target, targetName: 'fixture', executeCommand: async (command: CommandInvocation, input: RemoteCommandRunInput) => {
    seen = input;
    input.onProgress?.({ requestId: 'request', target: 'fixture', sequence: 1, at: 10, elapsedMs: 5, state: 'running', message: 'Fixture running' });
    return runWorkspaceCommand(command, input);
  } };
  const capability = createRemoteCliWorkflowCapability(options);
  options.repoRoot = path.join(directory, 'not-used'); options.timeoutMs = 1;
  const stdin = 'literal input: $(not-executed)\n中文\0end';
  const args = ['-e', 'let data="";process.stdin.setEncoding("utf8");process.stdin.on("data",c=>data+=c);process.stdin.on("end",()=>{require("node:fs").writeFileSync("result.txt",data);console.log(JSON.stringify({args:process.argv.slice(1),stdin:data}));console.error("stderr evidence")})'];
  const extraArgs = ['--', 'space value', '$(literal)', 'quotes "text"', 'line\nbreak'];
  const output = await capability.execute({ command: process.execPath, args, extraArgs, stdin }, context(events)) as JsonObject;
  assert.equal(seen!.repoRoot, directory);
  assert.equal(seen!.timeoutMs, 4000);
  assert.equal(seen!.attempt, 3);
  assert.equal(seen!.operationId, 'commands/invoke');
  assert.equal(seen!.prompt, '');
  assert.equal(seen!.env, undefined);
  assert.equal(seen!.model, undefined);
  assert.equal(fs.readFileSync(path.join(directory, 'result.txt'), 'utf8'), stdin);
  assert.deepEqual(JSON.parse(String(output.stdout)), { args: extraArgs.slice(1), stdin });
  assert.equal(output.stderr, 'stderr evidence\n');
  assert.equal(output.ok, true);
  assert.equal(output.exitCode, 0);
  assert.equal('usage' in output, false);
  assert.ok(events.some(event => event.type === 'command.log'));
  assert.ok(events.some(event => event.type === 'command.progress' && event.sequence === 1));
  assert.deepEqual(capability.effects, ['process.execute', 'filesystem.write']);
  assert.equal(capability.resource, 'remote-cli');
  assert.equal(capability.id, 'remote-cli');
  assert.equal(capability.nodeType, 'remote-cli');
});

test('workflow command inputs cannot replace host connection, cwd, environment or shell configuration', async () => {
  let calls = 0;
  const capability = createRemoteCliWorkflowCapability({ repoRoot: '.', timeoutMs: 1000, target,
    executeCommand: async () => { calls++; return complete(); } });
  const invalidInputs: JsonObject[] = [
    { command: 'custom-cli', shell: true }, { command: 'custom-cli', env: { TOKEN: 'secret' } },
    { command: 'custom-cli', target: 'other-host' }, { command: 'custom-cli', repoRoot: '/other' },
    { command: 'custom-cli', timeoutMs: 1 }, { command: 'custom-cli', model: 'provider/model' },
    { command: 'custom-cli', agent: 'codex' }, { command: 'custom-cli\nother' },
    { command: 'custom-cli', args: ['\0'] }, { command: 'custom-cli', args: Array(256).fill('a'), extraArgs: ['too-many'] },
  ];
  for (const input of invalidInputs) await assert.rejects(capability.execute(input, context()), /Remote command input|Command invocation|Command args/);
  assert.equal(calls, 0);
  await capability.execute({ command: 'unregistered-cli', stdin: '' }, context());
  assert.equal(calls, 1);
});

test('workflow command succeeds only after zero exit and confirmed cleanup, and rejects malformed or oversized output', async () => {
  let result = complete(), calls = 0;
  const capability = createRemoteCliWorkflowCapability({ repoRoot: '.', timeoutMs: 1000, target,
    executeCommand: async () => { calls++; return result; } });
  for (const failed of [
    { ...complete(), ok: false, exitCode: 1, summary: 'exit failure' },
    { ...complete(), exitCode: null, summary: 'missing exit' },
    { ...complete(), cleanupPending: true, summary: 'still running' },
  ]) {
    result = failed;
    await assert.rejects(capability.execute({ command: 'custom' }, context()), /Remote command failed/);
  }
  result = { ...complete(), durationMs: -1 };
  await assert.rejects(capability.execute({ command: 'custom' }, context()), /Invalid remote command output/);
  result = { ...complete(), stdout: '中'.repeat(3 * 1024 * 1024) };
  await assert.rejects(capability.execute({ command: 'custom' }, context()), /output exceeds byte limit/);
  const abort = new AbortController(); abort.abort();
  const before = calls;
  await assert.rejects(capability.execute({ command: 'custom' }, { ...context(), signal: abort.signal }), /abort/i);
  assert.equal(calls, before);
});

function templatedWorkflow(modelArgs?: string[], parallel = false, codexVersion = '1'): string {
  return stringify({ name: 'remote-cli-composition', version: '1', description: 'Reuse dedicated remote-cli command templates',
    input: { type: 'object', required: ['prompt'], additionalProperties: false, properties: { prompt: { type: 'string', minLength: 1, maxLength: 8388608 } } },
    output: { type: 'object' }, outputs: { codex: { node: 'codex' }, claude: { node: 'claude' }, pi: { node: 'pi' } },
    nodes: [
      { name: 'codex', type: 'remote-cli', template: { name: 'codex', version: codexVersion },
        inputs: { prompt: { input: 'prompt' }, ...(modelArgs ? { modelArgs: { value: modelArgs } } : {}) } },
      { name: 'claude', type: 'remote-cli', template: { name: 'claude-code', version: '1' },
        ...(!parallel ? { depends_on: ['codex'] } : {}), inputs: { prompt: { input: 'prompt' } } },
      { name: 'pi', type: 'remote-cli', template: { name: 'pi', version: '1' },
        ...(!parallel ? { depends_on: ['claude'] } : {}), inputs: { prompt: { input: 'prompt' } } },
    ] });
}

test('remote-cli direct nodes execute the typed runner and reject code or llm capability substitution', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-remote-cli-type-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new MemoryWorkflowStore(), registry = new WorkflowRegistry(store);
  const capability = createRemoteCliWorkflowCapability({ repoRoot: directory, timeoutMs: 4000, target,
    executeCommand: (command, input) => runWorkspaceCommand(command, input) });
  const definition = {
    name: 'typed-direct-command', version: '1', description: 'Run one literal command',
    input: { type: 'object', properties: { data: { type: 'string' } }, required: ['data'], additionalProperties: false },
    output: { type: 'object' }, outputs: { result: { node: 'invoke' } },
    nodes: [{ name: 'invoke', type: 'remote-cli', inputs: {
      command: { value: process.execPath }, args: { value: ['-e', 'process.stdin.pipe(process.stdout)'] }, stdin: { input: 'data' },
    } }],
  };
  const planning = { registry, capabilities: [capability], policy: { allowedEffects: capability.effects! } };
  const plan = await compileWorkflowPlan(stringify(definition), planning);
  assert.deepEqual(plan.workflows[plan.root]!.children, {});
  assert.equal(Object.keys(plan.workflows[plan.root]!.remoteCliTemplates ?? {}).length, 0);
  const run = await executeWorkflowPlan({ plan, store, capabilities: [capability], input: { data: 'typed workflow input 雪' }, runId: 'direct-remote-cli' });
  assert.equal(run.status, 'succeeded');
  assert.equal((run.output!.result as JsonObject).stdout, 'typed workflow input 雪');

  const ordinaryCapability = { ...capability };
  delete ordinaryCapability.nodeType;
  await assert.rejects(compileWorkflowPlan(stringify(definition), { ...planning, capabilities: [ordinaryCapability] }), /node type|remote-cli|category/i);
  const codeNode = { ...definition, nodes: [{ name: 'invoke', type: 'code', function: 'remote-cli', inputs: definition.nodes[0]!.inputs }] };
  await assert.rejects(compileWorkflowPlan(stringify(codeNode), planning), /node type|remote-cli|category/i);
  const llmNode = { ...definition, nodes: [{ name: 'invoke', type: 'llm', runner: 'remote-cli', tools: [], prompt: { template: 'prompt' } }] };
  await assert.rejects(compileWorkflowPlan(stringify(llmNode), planning), /node type|remote-cli|category/i);
  const codeTemplate = { ...definition, nodes: [{ ...codeNode.nodes[0], template: { name: 'codex', version: '1' } }] };
  await assert.rejects(compileWorkflowPlan(stringify(codeTemplate), planning), /another node type|unsupported|template/i);
});

test('dedicated CLI templates reuse one typed capability and lock every command/flag/model binding without child workflows', async () => {
  const store = new MemoryWorkflowStore(), registry = new WorkflowRegistry(store), remoteCliTemplates = new RemoteCliTemplateRegistry(store);
  const templates = await registerRemoteCliTemplates(remoteCliTemplates);
  assert.deepEqual(templates.map(template => template.definition.name), [...REMOTE_CLI_TEMPLATE_NAMES]);
  assert.ok(templates.every(template => template.definition.version === '1'));
  assert.deepEqual(await registry.list(), []);
  assert.throws(() => loadRemoteCliTemplate('not-a-template' as 'codex'), /Unknown remote-cli template/);
  for (const template of templates) {
    assert.equal(template.definition.type, 'remote-cli');
    assert.equal('nodes' in template.definition, false);
    assert.equal('output' in template.definition, false);
  }
  await assert.rejects(registry.register(loadRemoteCliTemplate('codex')), /nodes|field|workflow/i);
  const invoked: CommandInvocation[] = [];
  const capability = createRemoteCliWorkflowCapability({ repoRoot: '.', timeoutMs: 1000, target,
    executeCommand: async (command, input) => { invoked.push(command); input.log('executed explicit command'); return { ...complete(), stdout: command.stdin ?? '' }; } });
  const planning = { registry, remoteCliTemplates, capabilities: [capability], policy: { allowedEffects: capability.effects! } };
  const plan = await compileWorkflowPlan(templatedWorkflow(['--model', 'workflow-model']), planning);
  assert.equal(Object.keys(plan.workflows).length, 1);
  assert.deepEqual(plan.workflows[plan.root]!.children, {});
  assert.deepEqual(Object.keys(plan.workflows[plan.root]!.remoteCliTemplates!), ['codex', 'claude', 'pi']);
  const secondPlan = await compileWorkflowPlan(templatedWorkflow(['--model', 'other-model']), planning);
  assert.notEqual(plan.hash, secondPlan.hash);
  await assert.rejects(compileWorkflowPlan(templatedWorkflow(), { ...planning, policy: { allowedEffects: ['filesystem.write'] } }), /unauthorized effect/);
  assert.equal(invoked.length, 0);
  const run = await executeWorkflowPlan({ plan, store, capabilities: [capability], input: { prompt: 'Implement exactly this task' }, runId: 'template-commands' });
  assert.equal(run.status, 'succeeded');
  assert.deepEqual(invoked.map(command => command.command), ['codex', 'claude', 'pi']);
  assert.deepEqual(invoked[0]!.args.slice(-2), ['--model', 'workflow-model']);
  assert.ok(invoked[0]!.args.includes('--skip-git-repo-check'));
  assert.ok(invoked[0]!.args.includes('workspace-write'));
  assert.ok(invoked[1]!.args.includes('dontAsk'));
  assert.ok(invoked[1]!.args.includes('Read,Edit,Write,Bash,Glob,Grep'));
  assert.equal(invoked[1]!.args.includes('--dangerously-skip-permissions'), false);
  assert.deepEqual(invoked[2]!.args, ['--print', '--mode', 'json', '--no-session']);
  assert.ok(invoked.every(command => command.stdin === 'Implement exactly this task'));
  assert.equal(run.events.filter(event => event.type === 'capability_event').length, 3);
  assert.equal(JSON.stringify(plan).includes('fixed-helper.cjs'), false);
  const updated = parse(loadRemoteCliTemplate('codex'));
  updated.version = '2'; updated.inputs.args.value.push('--new-template-flag');
  await remoteCliTemplates.register(stringify(updated));
  assert.notEqual((await compileWorkflowPlan(templatedWorkflow(undefined, false, '2'), planning)).hash, plan.hash);
  invoked.length = 0;
  await executeWorkflowPlan({ plan, store, capabilities: [capability], input: { prompt: 'Use the locked version' }, runId: 'locked-template-commands' });
  assert.equal(invoked[0]!.args.includes('--new-template-flag'), false);
  assert.deepEqual(invoked[0]!.args.slice(-2), ['--model', 'workflow-model']);
  updated.version = '1';
  await assert.rejects(remoteCliTemplates.register(stringify(updated)), /immutable/);
});

test('parallel dedicated templates serialize access to the default remote-cli resource', async () => {
  const store = new MemoryWorkflowStore(), registry = new WorkflowRegistry(store), remoteCliTemplates = new RemoteCliTemplateRegistry(store);
  await registerRemoteCliTemplates(remoteCliTemplates);
  let active = 0, maximum = 0, completed = 0;
  const capability = createRemoteCliWorkflowCapability({ repoRoot: '.', timeoutMs: 1000, target,
    executeCommand: async () => { active++; maximum = Math.max(maximum, active); await new Promise(resolve => setTimeout(resolve, 15)); active--; completed++; return complete(); } });
  const plan = await compileWorkflowPlan(templatedWorkflow(undefined, true), { registry, remoteCliTemplates, capabilities: [capability], policy: { allowedEffects: capability.effects! } });
  const run = await executeWorkflowPlan({ plan, store, capabilities: [capability], input: { prompt: 'task' }, runId: 'serialized-commands', maxConcurrency: 3 });
  assert.equal(run.status, 'succeeded');
  assert.equal(completed, 3);
  assert.equal(maximum, 1);
});

test('command capability requires fixed operator options within the remote protocol limits', () => {
  for (const timeoutMs of [0, -1, 86_400_001, 1.5]) assert.throws(() => createRemoteCliWorkflowCapability({ repoRoot: '.', timeoutMs, target }), /timeoutMs/);
  assert.throws(() => createRemoteCliWorkflowCapability({ repoRoot: '', timeoutMs: 1000, target }), /repoRoot/);
  assert.throws(() => createRemoteCliWorkflowCapability({ repoRoot: '.', timeoutMs: 1000, target: undefined as never }), /operator-owned target/);
  assert.throws(() => createRemoteCliWorkflowCapability({ repoRoot: '.', timeoutMs: 1000, target, resource: '' }), /resource/);
});
