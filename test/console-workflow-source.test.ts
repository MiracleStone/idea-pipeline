import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { stringify } from 'yaml';
import { runWorkflowFile } from '../src/cli/workflowRun';
import { startWorkflowConsole, type WorkflowConsole } from '../src/console/server';

interface SourceView { sources: { name: string; yaml: string; hash: string }[]; review: { revision: number; sourceHash: string; planHash: string; state: string }; canSave: boolean; canApprove: boolean }
async function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-source-api-')), repo = path.join(root, 'repo');
  fs.mkdirSync(repo); fs.writeFileSync(path.join(repo, 'input.txt'), 'Original fixture input');
  const config = path.join(root, 'operator.json'), input = path.join(root, 'input.json'), yamlFile = path.join(root, 'workflow.yaml'), storeRoot = path.join(root, 'store'), marker = path.join(root, 'executed.txt');
  fs.writeFileSync(config, JSON.stringify({ repoRoot: repo, runners: { 'remote-cli': {} } }));
  fs.writeFileSync(input, '{}');
  const yaml = (output: string) => stringify({ name: 'source-review-fixture', version: '1', description: 'Source editing fixture', input: { type: 'object' }, output: { type: 'object' },
    outputs: { stdout: { node: 'task', path: ['stdout'] } }, nodes: [{ name: 'task', type: 'remote-cli', inputs: { command: { value: process.execPath }, args: { value: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)},${JSON.stringify(output)});process.stdout.write(${JSON.stringify(output)})`] } } }] });
  fs.writeFileSync(yamlFile, yaml('original'));
  const controller = new AbortController(); let console!: WorkflowConsole, ready!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  const running = runWorkflowFile({ yamlFile, configFile: config, inputFile: input, storeRoot, runId: 'source-api-fixture', workflowNeedApproval: true, signal: controller.signal,
    routerOptions: { reservationRoot: path.join(root, 'reservations') }, onWorkflowReady: async ({ compile }) => { console = await startWorkflowConsole({ storeRoot, runId: 'source-api-fixture', compileWorkflow: compile, pollMs: 50 }); ready(); } });
  // Attach rejection immediately; fixture cleanup may intentionally cancel an approval wait.
  const settled = running.catch(() => undefined);
  await started;
  t.after(async () => { controller.abort(new Error('Fixture complete')); await settled; await console.close(); assert.equal(path.dirname(root), os.tmpdir()); fs.rmSync(root, { recursive: true, force: true }); });
  const headers = { Authorization: `Bearer ${new URL(console.url).hash.slice(1)}`, 'Content-Type': 'application/json' };
  const api = (method = 'GET', body?: unknown, route = '/api/workflow-source') => fetch(`${console.endpoint}${route}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const read = async () => await (await api()).json() as SourceView;
  return { root, yaml, yamlFile, marker, console, running, api, read, headers };
}
test('workflow source APIs validate edits, require current explicit approval and execute exactly the saved revision', async t => {
  const f = await fixture(t), initial = await f.read();
  assert.equal(initial.canSave, true); assert.equal(initial.canApprove, true); assert.equal(initial.review.state, 'awaiting-approval');
  assert.equal(initial.sources[0]!.yaml, f.yaml('original')); assert.equal(fs.existsSync(f.marker), false);
  const invalid = await f.api('PUT', { expectedRevision: initial.review.revision, yaml: 'nodes: [' });
  assert.equal(invalid.status, 400); assert.equal((await f.read()).review.revision, initial.review.revision);
  const forbidden = await f.api('PUT', { expectedRevision: initial.review.revision, yaml: f.yaml('forbidden').replace('type: remote-cli', 'type: llm') });
  assert.equal(forbidden.status, 400); assert.equal((await f.read()).sources[0]!.yaml, f.yaml('original'));
  const savedResponse = await f.api('PUT', { expectedRevision: initial.review.revision, yaml: f.yaml('saved revision') });
  assert.equal(savedResponse.status, 200);
  const saved = await savedResponse.json() as SourceView;
  assert.equal(saved.sources[0]!.yaml, f.yaml('saved revision')); assert.equal(fs.existsSync(f.marker), false);
  const stale = await f.api('POST', { expectedRevision: initial.review.revision, sourceHash: initial.review.sourceHash, planHash: initial.review.planHash, decision: 'approve' }, '/api/workflow-approval');
  assert.equal(stale.status, 409); assert.equal(fs.existsSync(f.marker), false);
  const missingDecision = await f.api('POST', { expectedRevision: saved.review.revision, sourceHash: saved.review.sourceHash, planHash: saved.review.planHash }, '/api/workflow-approval');
  assert.equal(missingDecision.status, 400);
  const approval = await f.api('POST', { expectedRevision: saved.review.revision, sourceHash: saved.review.sourceHash, planHash: saved.review.planHash, decision: 'approve' }, '/api/workflow-approval');
  assert.equal(approval.status, 200); assert.equal((await f.running).status, 'succeeded');
  assert.equal(fs.readFileSync(f.marker, 'utf8'), 'saved revision'); assert.equal(fs.readFileSync(f.yamlFile, 'utf8'), f.yaml('original'));
  const completed = await f.read(); assert.equal(completed.review.state, 'completed'); assert.equal(completed.canSave, false); assert.equal(completed.canApprove, false);
  assert.equal((await f.api('PUT', { expectedRevision: completed.review.revision, yaml: f.yaml('too late') })).status, 400);
  const reopened = await startWorkflowConsole({ storeRoot: path.join(f.root, 'store'), runId: 'source-api-fixture' });
  try { const read = await fetch(`${reopened.endpoint}/api/workflow-source`, { headers: { Authorization: `Bearer ${new URL(reopened.url).hash.slice(1)}` } }); assert.equal((await read.json() as SourceView).sources[0]!.yaml, f.yaml('saved revision')); }
  finally { await reopened.close(); }
});
test('source mutation is authenticated, same-origin and unavailable in a read-only viewer', async t => {
  const f = await fixture(t), view = await f.read();
  const body = JSON.stringify({ expectedRevision: view.review.revision, yaml: f.yaml('write') });
  assert.equal((await fetch(`${f.console.endpoint}/api/workflow-source`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body })).status, 401);
  assert.equal((await fetch(`${f.console.endpoint}/api/workflow-source`, { method: 'PUT', headers: { ...f.headers, Origin: 'https://untrusted.example' }, body })).status, 403);
  const readOnly = await startWorkflowConsole({ storeRoot: path.join(f.root, 'store'), runId: 'source-api-fixture' });
  try { assert.equal((await fetch(`${readOnly.endpoint}/api/workflow-source`, { method: 'PUT', headers: { Authorization: `Bearer ${new URL(readOnly.url).hash.slice(1)}`, 'Content-Type': 'application/json' }, body })).status, 409); }
  finally { await readOnly.close(); }
  assert.equal((await f.read()).review.revision, view.review.revision); assert.equal(fs.existsSync(f.marker), false);
});
