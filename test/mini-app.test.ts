import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { contentHash } from '@nomi-ai/workflow';
import { createWorkflowMiniApp, renderWorkflowMiniAppHtml, runWorkflowMiniAppStdio, WORKFLOW_MINI_APP_URI } from '../src/console/miniApp';
import { createConsoleFixture } from './fixtures/consoleFixture';
import { startWorkflowConsole } from '../src/console/server';
import { createMiniAppReviewFixture } from './fixtures/miniAppReviewFixture';
import { readWorkflowReview } from '../src/goal/workflowReview';

test('mini app reuses real assets with an inline host bridge and no localhost credentials', () => {
  const html = renderWorkflowMiniAppHtml();
  assert.match(html, /ui\/initialize/); assert.match(html, /workflow_console_read/);
  assert.match(html, /window.WorkflowToolView =/); assert.match(html, /id="trace-tools"/);
  assert(!html.includes('src="./app.js"')); assert(!html.includes('href="./styles.css"'));
  assert(!html.includes('127.0.0.1')); assert(!html.includes('const token = location.hash.slice(1)'));
  for (const script of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) assert.doesNotThrow(() => new vm.Script(script[1]!));
});

test('MCP mini app reads the fixed saved run and rejects path, URL, method and resource substitution', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-mini-app-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const data = await createConsoleFixture({ storeRoot: path.join(directory, 'state') });
  const app = await createWorkflowMiniApp(data); t.after(() => app.close());
  const tools = await app.handle('tools/list') as { tools: {name:string;_meta: {ui:{resourceUri?:string;visibility?:string[]}}}[] };
  assert.equal(tools.tools[0]!._meta.ui.resourceUri, WORKFLOW_MINI_APP_URI);
  assert.deepEqual(tools.tools[1]!._meta.ui.visibility, ['app']);
  const resource = await app.handle('resources/read', { uri: WORKFLOW_MINI_APP_URI }) as {contents:{mimeType:string;_meta:Record<string,unknown>}[]};
  assert.equal(resource.contents[0]!.mimeType, 'text/html;profile=mcp-app');
  assert.deepEqual(resource.contents[0]!._meta['openai/ui'], { availableDisplayModes: ['inline', 'fullscreen'], preferredDisplayMode: 'inline' });
  const call = (args: unknown) => app.handle('tools/call', { name: 'workflow_console_read', arguments: args });
  const snapshot = await call({ route: '/api/run' }) as {structuredContent:{status:number;body:string}};
  assert.equal(snapshot.structuredContent.status, 200); assert.equal(JSON.parse(snapshot.structuredContent.body).runId, data.runId);
  for (const args of [{route:'https://external.invalid/api/run'}, {route:'//external.invalid/api/run'}, {route:'/api/run',storeRoot:directory}, {route:'/api/run',method:'POST'}, {route:'/api/unknown'}]) await assert.rejects(call(args));
  await assert.rejects(app.handle('resources/read', { uri: 'file:///secret' }));
  const invalid = await call({route:'/api/run?storeRoot=other'}) as {structuredContent:{status:number}};
  assert.equal(invalid.structuredContent.status, 400);
  await data.run();
  const output = await call({route:'/api/stream?node=tests'}) as {structuredContent:{body:string}};
  const packet = JSON.parse(output.structuredContent.body);
  assert.equal(packet.type, 'output'); assert(packet.conversation.some((item:{kind:string}) => item.kind === 'tool'));
});

test('stdio emits valid MCP JSON-RPC only and closes its listener on EOF', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-mini-stdio-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const data = await createConsoleFixture({ storeRoot: path.join(directory, 'state') });
  const input = new PassThrough(), output = new PassThrough(); let text = '';
  output.on('data', chunk => { text += String(chunk); });
  const running = runWorkflowMiniAppStdio(data, input, output);
  input.end(JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18'}})+'\n'+JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n'+JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/list'})+'\n');
  await running;
  const replies = text.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(replies.length, 2); assert.equal(replies[0].id, 1); assert.equal(replies[1].result.tools[0].name, 'workflow_console_view');
});

test('live console connection preserves server ownership and hides its token while restricting action endpoints', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-mini-connect-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const data = await createConsoleFixture({ storeRoot: path.join(directory, 'state') });
  const server = await startWorkflowConsole(data); t.after(() => server.close());
  const app = await createWorkflowMiniApp({consoleUrl:server.url});
  const view = await app.handle('tools/call',{name:'workflow_console_view',arguments:{}});
  const resource = await app.handle('resources/read',{uri:WORKFLOW_MINI_APP_URI});
  const token = new URL(server.url).hash.slice(1);
  assert(!JSON.stringify(view).includes(token)); assert(!JSON.stringify(resource).includes(token));
  const action = (arguments_:unknown) => app.handle('tools/call',{name:'workflow_console_action',arguments:arguments_});
  for(const args of [{route:'/api/run',method:'POST',body:'{}'}, {route:'/api/workflow-source?extra=1',method:'PUT',body:'{}'}, {route:'/api/workflow-approval',method:'PUT',body:'{}'}, {route:'/api/workflow-source',method:'PUT',body:'invalid json'}]) await assert.rejects(action(args));
  for (const url of ['https://127.0.0.1:1234/#'+token, 'http://example.com:1234/#'+token, 'http://127.0.0.1:1234/#short']) await assert.rejects(createWorkflowMiniApp({consoleUrl:url}));
  await app.close(); assert.equal((await fetch(server.endpoint)).status,200, 'closing the bridge must not stop the existing live CLI console');
});

test('mini app action bridge saves compiled source and approves only the exact saved revision', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-mini-review-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const data = await createMiniAppReviewFixture(path.join(directory, 'state'));
  const server = await startWorkflowConsole({ ...data, compileWorkflow: data.compile }); t.after(() => server.close());
  const app = await createWorkflowMiniApp({ consoleUrl: server.url }); t.after(() => app.close());
  const read = await app.handle('tools/call', {name:'workflow_console_read',arguments:{route:'/api/workflow-source'}}) as {structuredContent:{body:string}};
  assert.equal(JSON.parse(read.structuredContent.body).canSave,true);
  assert.equal((await readWorkflowReview(data.store,data.runId))!.approval,undefined);
  const yaml = data.yaml.replace('Workflow 控制台 · 离线验收 fixture', 'Saved by mini app fixture');
  const saved = await app.handle('tools/call',{name:'workflow_console_action',arguments:{route:'/api/workflow-source',method:'PUT',body:JSON.stringify({expectedRevision:data.review.revision,yaml})}}) as {structuredContent:{status:number;body:string}};
  assert.equal(saved.structuredContent.status,200,saved.structuredContent.body);
  const source = JSON.parse(saved.structuredContent.body);
  assert.equal(source.sources.find((item:{name:string})=>item.name===source.root).yaml,yaml);
  assert.equal((await readWorkflowReview(data.store,data.runId))!.approval,undefined);
  const approved = await app.handle('tools/call',{name:'workflow_console_action',arguments:{route:'/api/workflow-approval',method:'POST',body:JSON.stringify({expectedRevision:source.review.revision,sourceHash:source.review.sourceHash,planHash:source.review.planHash,decision:'approve'})}}) as {structuredContent:{status:number;body:string}};
  assert.equal(approved.structuredContent.status,200); assert.equal(JSON.parse(approved.structuredContent.body).review.state,'approved');
  assert.equal((await readWorkflowReview(data.store,data.runId))!.approval!.sourceHash,contentHash(yaml));
  assert.equal(await data.store.read(`runs/${data.runId}`),null, 'view and approval tools do not launch agents');
});

test('packaged CLI mini-app route initializes as clean stdio MCP without stdout banners', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-mini-bin-'));
  t.after(() => fs.rmSync(directory,{recursive:true,force:true}));
  const data = await createConsoleFixture({storeRoot:path.join(directory,'state')});
  const binary = path.resolve(__dirname,'../bin/idea-pipeline.cjs');
  const child = spawn(process.execPath,[binary,'workflow','mini-app','--store-root',data.storeRoot,'--run-id',data.runId],{cwd:path.resolve(__dirname,'../../..'),stdio:['pipe','pipe','pipe']});
  t.after(()=>{if(child.exitCode===null)child.kill();});
  let stdout='',stderr='';child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
  child.stdout.on('data',chunk=>{stdout+=chunk;});child.stderr.on('data',chunk=>{stderr+=chunk;});
  const finished = new Promise<number|null>((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
  child.stdin.end([{id:1,method:'initialize',params:{protocolVersion:'2025-06-18'}},{id:2,method:'tools/list'},{id:3,method:'tools/call',params:{name:'workflow_console_view',arguments:{}}}].map(request=>JSON.stringify({jsonrpc:'2.0',...request})+'\n').join(''));
  assert.equal(await finished,0,stderr);
  const replies=stdout.trim().split('\n').map(line=>JSON.parse(line));
  assert.deepEqual(replies.map(reply=>reply.id),[1,2,3]); assert(replies.every(reply=>reply.jsonrpc==='2.0'&&reply.result&&!reply.error));
  assert.equal(replies[1].result.tools[0]._meta.ui.resourceUri,WORKFLOW_MINI_APP_URI);
  assert.equal(replies[2].result.structuredContent.runId,data.runId); assert.equal(stderr,'');
});
