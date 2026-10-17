import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { stringify } from 'yaml';
import { FileWorkflowStore } from '@nomi-ai/workflow/node';
import { approveWorkflowReview, readWorkflowReview, saveWorkflowReview } from '../src/goal/workflowReview';

import { parseWorkflowRunConfiguration, runWorkflowFile, runWorkflowRunCli } from '../src/cli/workflowRun';

function setup(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-workflow-run-')), source = path.join(root, 'source');
  fs.mkdirSync(source); fs.writeFileSync(path.join(source, 'input.txt'), 'original');
  const config = path.join(root, 'operator.json'), input = path.join(root, 'input.json'), yaml = path.join(root, 'work.workflow.yaml'), store = path.join(root, 'workflow-state');
  fs.writeFileSync(config, JSON.stringify({ repoRoot: source, runners: { 'remote-cli': {} } }));
  fs.writeFileSync(input, JSON.stringify({ prompt: 'literal $() ` 雪' }));
  t.after(() => { assert.equal(path.dirname(root), os.tmpdir()); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, source, config, input, yaml, store, options: { yamlFile: yaml, configFile: config, inputFile: input,
    storeRoot: store, runId: 'workflow-run-test', routerOptions: { reservationRoot: path.join(root, 'reservations') } } };
}
function workflow(node: object) {
  return stringify({ name: 'normal-workflow', version: '1', description: 'A remote CLI leaf in ordinary YAML',
    input: { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'], additionalProperties: false },
    output: { type: 'object', properties: { stdout: { type: 'string' } }, required: ['stdout'], additionalProperties: false },
    outputs: { stdout: { node: 'task', path: ['stdout'] } }, nodes: [{ name: 'task', type: 'remote-cli', ...node }] });
}

test('normal workflow entry compiles and executes a Node command locally then resumes its saved output', async t => {
  const f = setup(t), count = path.join(f.root, 'count.txt'), events: string[] = [];
  const script = `const fs=require('fs'),p=${JSON.stringify(count)};fs.writeFileSync(p,String(fs.existsSync(p)?Number(fs.readFileSync(p,'utf8'))+1:1));let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>{fs.writeFileSync('input.txt',s);process.stdout.write(s);});`;
  fs.writeFileSync(f.yaml, workflow({ inputs: { command: { value: process.execPath }, args: { value: ['-e', script] }, stdin: { input: 'prompt' } } }));
  const result = await runWorkflowFile({ ...f.options, onEvent: event => { events.push(event.type); } });
  assert.equal(result.status, 'succeeded'); assert.deepEqual(result.output, { stdout: 'literal $() ` 雪' });
  assert.equal(fs.readFileSync(path.join(f.source, 'input.txt'), 'utf8'), 'literal $() ` 雪');
  assert(events.includes('capability_event'));
  const resumed = await runWorkflowFile({ ...f.options, resume: true });
  assert.equal(resumed.status, 'succeeded'); assert.equal(fs.readFileSync(count, 'utf8'), '1');
  fs.writeFileSync(f.input, JSON.stringify({ prompt: 'changed' }));
  await assert.rejects(runWorkflowFile({ ...f.options, resume: true }), /input changed/);
});

test('workflow entry invokes a dedicated custom template through an actual helper subprocess and applies returned files', async t => {
  const f = setup(t), template = path.join(f.root, 'node-template.yaml'), stages = path.join(f.root, 'stages'); fs.mkdirSync(stages);
  fs.writeFileSync(template, stringify({ type: 'remote-cli', name: 'node-file', version: '1', description: 'Read literal stdin and return one file',
    input: { type: 'object', required: ['text'], properties: { text: { type: 'string' } }, additionalProperties: false },
    inputs: { command: { value: process.execPath }, args: { value: ['-e', 'let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>{require("fs").writeFileSync("input.txt",s);console.log("from-helper 雪");});'] }, stdin: { input: 'text' } } }));
  fs.writeFileSync(f.config, JSON.stringify({ repoRoot: f.source, templateFiles: [template], runners: { 'remote-cli': {
    target: { type: 'command', command: process.execPath, args: ['--require', path.join(__dirname, 'fixtures/register-typescript.cjs'),
      path.join(__dirname, 'fixtures/remote-command-helper.fixture.ts'), stages] }, fallback: 'error' } } }));
  fs.writeFileSync(f.yaml, workflow({ template: { name: 'node-file', version: '1' }, inputs: { text: { input: 'prompt' } } }));
  const result = await runWorkflowFile(f.options);
  assert.equal(result.status, 'succeeded'); assert.deepEqual(result.output, { stdout: 'from-helper 雪\n' });
  assert.equal(fs.readFileSync(path.join(f.source, 'input.txt'), 'utf8'), 'literal $() ` 雪'); assert.deepEqual(fs.readdirSync(stages), []);
});

test('failed invoked command is not silently retried locally by the workflow entry', async t => {
  const f = setup(t); let remote = 0, local = 0;
  fs.writeFileSync(f.config, JSON.stringify({ repoRoot: f.source, runners: { 'remote-cli': { targets: [
    { name: 'one', target: { type: 'command', command: process.execPath, args: ['one'] } },
    { name: 'two', target: { type: 'command', command: process.execPath, args: ['two'] } } ] } } }));
  fs.writeFileSync(f.yaml, workflow({ inputs: { command: { value: 'node' }, args: { value: ['-e', '0'] } } }));
  await assert.rejects(runWorkflowFile({ ...f.options, routerOptions: { ...f.options.routerOptions,
    executeRemote: async () => { remote++; return { ok: false, exitCode: 3, durationMs: 1, summary: 'actual failure', stdout: '', stderr: '' }; },
    executeLocal: async () => { local++; throw new Error('Unexpected fallback'); } } }), /actual failure/);
  assert.equal(remote, 1); assert.equal(local, 0);
});

test('operator configuration resolves target and custom template paths and rejects unsupported routing fields', () => {
  const config = parseWorkflowRunConfiguration({ repoRoot: '.', templateFiles: ['template.yaml'], runners: { machine: {
    target: { type: 'agent-link', configFile: 'controller.json', peerId: 'peer-1', storeDir: 'proxy-state' }, fallback: 'wait' } } }, os.tmpdir());
  const target = config.runners.machine!.target!;
  assert.equal(target.type, 'agent-link'); if (target.type === 'agent-link') assert.equal(target.configFile, path.join(os.tmpdir(), 'controller.json'));
  assert.equal(config.templateFiles[0], path.join(os.tmpdir(), 'template.yaml'));
  assert.throws(() => parseWorkflowRunConfiguration({ runners: { 'remote-cli': { model: 'implicit-brand' } } }), /unsupported field model/);
  assert.throws(() => parseWorkflowRunConfiguration({ remoteMachine: 'unknown' }), /unsupported field remoteMachine/);
});

test('workflow command-line parser rejects missing, repeated and unknown options before executing', async () => {
  await assert.rejects(runWorkflowRunCli(['run', 'a.yaml']), /requires --config/);
  await assert.rejects(runWorkflowRunCli(['run', 'a.yaml', '--config', 'a.json', '--config', 'b.json']), /Invalid/);
  await assert.rejects(runWorkflowRunCli(['run', 'a.yaml', '--shell', 'powershell']), /Invalid/);
});

test('workflow approval blocks actual local commands and executes only the explicitly approved edited source', async t => {
  const f = setup(t), marker = path.join(f.root, 'executed.txt');
  const yaml = (value: string) => workflow({ inputs: { command: { value: process.execPath }, args: { value: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)},${JSON.stringify(value)});process.stdout.write(${JSON.stringify(value)})`] } } });
  fs.writeFileSync(f.yaml, yaml('original'));
  let ready!: () => void;
  const waiting = new Promise<void>(resolve => { ready = resolve; });
  let compile!: (yaml: string) => Promise<import('@nomi-ai/workflow').WorkflowPlan>;
  const running = runWorkflowFile({ ...f.options, workflowNeedApproval: true, onWorkflowReady: context => { compile = context.compile; ready(); } });
  await waiting;
  const store = new FileWorkflowStore(f.store), initial = (await readWorkflowReview(store, f.options.runId))!;
  assert.equal(fs.existsSync(marker), false);
  const edited = await saveWorkflowReview({ store, runId: f.options.runId, expectedRevision: initial.revision, yaml: yaml('approved edit'), compile });
  assert.equal(fs.existsSync(marker), false);
  await approveWorkflowReview({ store, runId: f.options.runId, expectedRevision: edited.revision, sourceHash: edited.sourceHash, planHash: edited.plan.hash });
  const result = await running;
  assert.deepEqual(result.output, { stdout: 'approved edit' });
  assert.equal(fs.readFileSync(marker, 'utf8'), 'approved edit');
  assert.equal(fs.readFileSync(f.yaml, 'utf8'), yaml('original'), 'original reusable file is preserved');
  const resumed = await runWorkflowFile({ ...f.options, resume: true });
  assert.equal(resumed.status, 'succeeded');
  assert.deepEqual(resumed.output, { stdout: 'approved edit' });
});

test('an interrupted approval wait remains gated on resume even when the flag is omitted', async t => {
  const f = setup(t), marker = path.join(f.root, 'executed.txt');
  fs.writeFileSync(f.yaml, workflow({ inputs: { command: { value: process.execPath }, args: { value: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)},'ran');console.log('ran')`] } } }));
  const first = new AbortController();
  await assert.rejects(runWorkflowFile({ ...f.options, workflowNeedApproval: true, signal: first.signal, onWorkflowReady: () => { first.abort(new Error('Pause awaiting review')); } }), /Pause awaiting review/);
  assert.equal(fs.existsSync(marker), false);
  const store = new FileWorkflowStore(f.store);
  const result = await runWorkflowFile({ ...f.options, resume: true, onWorkflowReady: async ({ review }) => {
    assert.equal(review.approvalRequired, true);
    assert.equal(fs.existsSync(marker), false);
    await approveWorkflowReview({ store, runId: f.options.runId, expectedRevision: review.revision, sourceHash: review.sourceHash, planHash: review.plan.hash });
  } });
  assert.equal(result.status, 'succeeded');
  assert.equal(fs.readFileSync(marker, 'utf8'), 'ran');
});
