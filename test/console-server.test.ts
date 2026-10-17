import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { contentHash } from '@nomi-ai/workflow';
import { startWorkflowConsole } from '../src/console/server';
import { runWorkflowViewCli } from '../src/cli/workflowView';
import { createConsoleFixture } from './fixtures/consoleFixture';

async function fixture(t: TestContext, gate?: (node: string, attempt: number) => Promise<void>) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-console-server-'));
  t.after(() => { assert.equal(path.dirname(directory), os.tmpdir()); fs.rmSync(directory, { recursive: true, force: true }); });
  const data = await createConsoleFixture({ storeRoot: path.join(directory, 'state'), gate, retry: true });
  const server = await startWorkflowConsole({ ...data, pollMs: 50 }); t.after(() => server.close());
  const token = new URL(server.url).hash.slice(1), headers = { Authorization: `Bearer ${token}` };
  const api = (route: string) => fetch(`${server.endpoint}${route}`, { headers });
  return { ...data, server, headers, api };
}
test('console serves bundled assets and rejects unauthenticated, cross-origin and write requests', async t => {
  const f = await fixture(t);
  const page = await fetch(f.server.endpoint); assert.equal(page.status, 200); assert.match(await page.text(), /app\.js/); assert.match(page.headers.get('content-security-policy')!, /frame-ancestors 'none'/);
  for (const file of ['app.js', 'styles.css']) assert.equal((await fetch(`${f.server.endpoint}/${file}`)).status, 200);
  const entry = await (await fetch(`${f.server.endpoint}/app.js`)).text();
  assert.match(entry, /window\.WorkflowToolView =/);
  assert(entry.indexOf('window.WorkflowToolView =') < entry.indexOf('const toolView = window.WorkflowToolView'), 'the shared presentation module must load before the UI in source and packaged viewers');
  assert.equal((await fetch(`${f.server.endpoint}/api/run`)).status, 401);
  assert.equal((await fetch(`${f.server.endpoint}/api/run`, { headers: { ...f.headers, Origin: 'https://other.example' } })).status, 403);
  assert.equal((await fetch(`${f.server.endpoint}/api/run`, { method: 'POST', headers: f.headers })).status, 405);
  assert.equal((await f.api('/api/run?storeRoot=arbitrary')).status, 400);
  assert.equal((await f.api('/api/node-output?node=unknown')).status, 400);
  assert.equal((await f.api('/api/node-output?node=spec&after=-1')).status, 400);
  assert.equal((await f.api('/api/node-output?node=spec&node=ui')).status, 400);
  const snapshot = await (await f.api('/api/run')).json() as { nodes: unknown[]; runStatus: string }; assert.equal(snapshot.nodes.length, 6); assert.equal(snapshot.runStatus, 'planned');
});
test('completed output streams all pages before completion, restores projection on reconnect, and isolates failed attempts', async t => {
  const f = await fixture(t); await f.run();
  const node = await (await f.api('/api/node-output?node=tests')).json() as { attempts: {ref: string;attempt:number}[]; output:{nextSequence:number} };
  assert.equal(node.attempts.length, 2);
  const response = await f.api(`/api/stream?node=tests&ref=${node.attempts[1]!.ref}&limit=1`);
  const packets = (await response.text()).trim().split('\n').map(line => JSON.parse(line));
  assert(packets.length > 5); assert.equal(packets.at(-1).output.hasMore, false);
  const entries = packets.flatMap(packet => packet.output.entries); assert.equal(new Set(entries.map(entry => entry.sequence)).size, entries.length);
  const items = packets.at(-1).conversation as {kind:string;text?:string;name?:string;status?:string}[];
  assert.equal(items.filter(item => item.kind === 'text').length, 1); assert(items.some(item => item.text?.includes('雪🙂'))); assert(items.some(item => item.kind === 'tool' && item.status === 'completed'));
  const reconnected = await f.api(`/api/stream?node=tests&ref=${node.attempts[1]!.ref}&after=${packets.at(-1).output.nextSequence}`);
  const reconnect = JSON.parse((await reconnected.text()).trim()); assert.equal(reconnect.output.entries.length, 0); assert.deepEqual(reconnect.conversation, items);
  const failure = await f.api(`/api/stream?node=tests&ref=${node.attempts[0]!.ref}`), failed = JSON.parse((await failure.text()).trim());
  assert(failed.output.entries.some((entry: {event:{text?:string}}) => entry.event.text?.includes('Exit code: 1'))); assert(failed.conversation.some((item:{kind:string;status:string})=>item.kind==='tool'&&item.status==='failed'));
  assert.equal((await f.api(`/api/node-output?node=ui&ref=${node.attempts[0]!.ref}`)).status, 400);
  const artifact = await (await f.api(`/api/node-artifact?node=tests&ref=${node.attempts[1]!.ref}&path=source.txt`)).json() as {content:string}; assert.equal(artifact.content, 'artifact from tests\n雪🙂');
  assert.equal((await f.api(`/api/node-artifact?node=tests&ref=${node.attempts[1]!.ref}&path=../session.json`)).status, 400);
});
test('live connection receives an active message before task finishes and resumes without repeating raw output', async t => {
  let release!:()=>void, ready!:()=>void;
  const barrier = new Promise<void>(resolve=>{release=resolve;}), started = new Promise<void>(resolve=>{ready=resolve;});
  t.after(()=>release());
  const f = await fixture(t, async node=>{if(node==='spec'){ready();await barrier;}}), running=f.run();
  await started;
  const response=await f.api('/api/stream?node=spec'), reader=response.body!.getReader();
  const first = new TextDecoder().decode((await reader.read()).value).trim().split('\n').map(line=>JSON.parse(line));
  assert.equal(first[0].output.complete,false);assert(first[0].conversation.some((item:{text?:string})=>item.text==='正在处理'));
  const cursor=first.at(-1).output.nextSequence; await reader.cancel(); release();await running;
  const packets=(await(await f.api(`/api/stream?node=spec&after=${cursor}`)).text()).trim().split('\n').map(line=>JSON.parse(line));
  assert(packets.flatMap(packet=>packet.output.entries).every(entry=>entry.sequence>cursor));assert(packets.at(-1).conversation.some((item:{text?:string})=>item.text?.includes('已完成 spec')));
});
test('an incomplete journal on a terminal node ends explicitly without claiming capture is complete', async t => {
  const f = await fixture(t); await f.run();
  const ref = f.refs.get('spec')![0]!, directory = path.join(f.storeRoot, 'goal-runs', contentHash(f.runId).slice(7, 39), 'tasks', 'outputs');
  const file = path.join(directory, ref), lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
  assert.equal(JSON.parse(lines.at(-1)!).kind, 'complete'); fs.writeFileSync(file, `${lines.slice(0,-1).join('\n')}\n`);
  const packets = (await (await f.api(`/api/stream?node=spec&ref=${ref}`)).text()).trim().split('\n').map(line=>JSON.parse(line));
  assert.equal(packets[0].output.complete, false); assert.equal(packets.at(-1).type, 'stream-ended'); assert.equal(packets.at(-1).reason, 'capture-incomplete'); assert.equal(packets.at(-1).complete, false);
});
test('CLI rejects invalid view flags without starting a service or creating a store', async () => {
  await assert.rejects(runWorkflowViewCli(['--run-id','x']),/requires/);
  await assert.rejects(runWorkflowViewCli(['--store-root','x','--run-id','y','--port','NaN']),/port/);
  await assert.rejects(runWorkflowViewCli(['--store-root','x','--run-id','y','--run-id','z']),/Use workflow view/);
});
test('an incomplete older attempt ends while the newer attempt is still running', async t => {
  let release!:()=>void, ready!:()=>void;
  const barrier = new Promise<void>(resolve=>{release=resolve;}), started = new Promise<void>(resolve=>{ready=resolve;});
  t.after(()=>release());
  const f = await fixture(t, async (node, attempt)=>{if(node==='tests'&&attempt===2){ready();await barrier;}}), running=f.run();
  await started;
  const ref=f.refs.get('tests')![0]!, file=path.join(f.storeRoot,'goal-runs',contentHash(f.runId).slice(7,39),'tasks','outputs',ref);
  const lines=fs.readFileSync(file,'utf8').trimEnd().split('\n');assert.equal(JSON.parse(lines.at(-1)!).kind,'complete');fs.writeFileSync(file,`${lines.slice(0,-1).join('\n')}\n`);
  const packets=(await(await f.api(`/api/stream?node=tests&ref=${ref}`)).text()).trim().split('\n').map(line=>JSON.parse(line));
  assert.equal(packets.at(-1).type,'stream-ended');assert.equal(packets.at(-1).complete,false);
  const snapshot=await(await f.api('/api/run')).json() as {runStatus:string};assert.equal(snapshot.runStatus,'running');
  release();await running;
});
