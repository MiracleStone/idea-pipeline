import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';

import { runRemoteCommandHelper } from '../src/remote/linkHelper';
import { createRemoteCommandAdapter } from '../src/remote/remoteAdapter';
import { runRemoteCommandProxy } from '../src/remote/linkProxy';
import { captureWorkspace } from '../src/remote/workspace';
import { parseRemoteAgentFrame } from '../src/remote/protocol';

const requireFixture = createRequire(__filename);
const client = requireFixture('@nomi/agent-link/client') as {
  saveConfig(file: string, config: unknown): void;
  pair(options: { url: string; invite: string; name: string; configPath: string }): Promise<{ peerId: string }>;
  receive(config: unknown, options: { waitMs: number }): Promise<{ messages: { type: string }[] }>;
};
const { createAgentLinkServer } = requireFixture('@nomi/agent-link') as {
  createAgentLinkServer(options: { stateDir: string }): {
    controllerToken: string; invite: string; listen(): Promise<{ port: number }>; close(): Promise<void>;
  };
};

async function setup(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-command-link-'));
  const source = path.join(root, 'source'), stages = path.join(root, 'stages');
  fs.mkdirSync(source); fs.mkdirSync(stages); fs.writeFileSync(path.join(source, 'input.txt'), 'original');
  const server = createAgentLinkServer({ stateDir: path.join(root, 'server') });
  const address = await server.listen();
  const config = { url: `http://127.0.0.1:${address.port}`, token: server.controllerToken, peerId: 'controller' };
  const configFile = path.join(root, 'controller.json'), peerFile = path.join(root, 'peer.json');
  client.saveConfig(configFile, config);
  const peer = await client.pair({ url: config.url, invite: server.invite, name: 'generic-helper', configPath: peerFile });
  const stop = new AbortController();
  const helper = runRemoteCommandHelper({ configFile: peerFile, storeRoot: path.join(root, 'helper'),
    workspaceRoot: stages, signal: stop.signal, pollMs: 30 }).then(() => undefined, error => error as Error);
  t.after(async () => {
    stop.abort();
    const error = await helper;
    await server.close();
    assert.equal(path.dirname(root), os.tmpdir()); fs.rmSync(root, { recursive: true, force: true });
    assert.equal(error, undefined, error?.message);
  });
  let ready = false;
  const deadline = Date.now() + 10_000;
  while (!ready && Date.now() < deadline) {
    const response = await client.receive(config, { waitMs: 30 });
    ready = response.messages.some(message => message.type === 'helper.ready');
  }
  assert(ready, 'helper must acquire its mailbox and announce readiness');
  const adapter = createRemoteCommandAdapter({ targetName: 'paired-helper', target: {
    type: 'command', command: process.execPath,
    args: ['--require', path.join(__dirname, 'fixtures/register-typescript.cjs'),
      path.join(__dirname, 'fixtures/remote-command-proxy.fixture.ts'), configFile, peer.peerId, path.join(root, 'controller')],
  } });
  return { root, source, stages, peerFile, configFile, peerId: peer.peerId, adapter };
}

test('paired persistent helper launches commands, streams progress and returns files through real HTTP', { timeout: 30_000 }, async t => {
  const f = await setup(t), logs: string[] = [];
  const result = await f.adapter.run({ command: process.execPath, args: ['-e',
    `let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>{console.log('running-remote');setTimeout(()=>{require('fs').writeFileSync('input.txt',s);process.stderr.write('actual diagnostic');},100);});`],
    stdin: 'literal 雪\n$()' }, {
    repoRoot: f.source, prompt: '', timeoutMs: 10_000, attempt: 1, log: line => logs.push(line),
  });
  assert.equal(result.ok, true, result.summary);
  assert.equal(result.stdout, 'running-remote\n'); assert.equal(result.stderr, 'actual diagnostic');
  assert(logs.some(line => line.includes('running-remote')));
  assert.equal(fs.readFileSync(path.join(f.source, 'input.txt'), 'utf8'), 'literal 雪\n$()');
  assert.deepEqual(fs.readdirSync(f.stages), []);
  assert.equal(result.usage, undefined);
  const second = await f.adapter.run({ command: process.execPath, args: ['-e', `console.log(require('fs').readFileSync('input.txt','utf8'));`] }, {
    repoRoot: f.source, prompt: '', timeoutMs: 10_000, attempt: 2, log: () => {},
  });
  assert.equal(second.ok, true, second.summary);
  assert.equal(second.stdout, 'literal 雪\n$()\n');
});

test('paired helper cancellation confirms subprocess exit and preserves local edits', { timeout: 30_000 }, async t => {
  const f = await setup(t), cancel = new AbortController(), logs: string[] = [];
  const result = await f.adapter.run({ command: process.execPath, args: ['-e',
    `require('fs').writeFileSync('input.txt','remote');console.log('cancel-ready');setInterval(()=>{},1000);`] }, {
    repoRoot: f.source, prompt: '', timeoutMs: 10_000, attempt: 1, signal: cancel.signal,
    log: line => { logs.push(line); if (line.includes('cancel-ready')) cancel.abort(); },
  });
  assert.equal(result.ok, false); assert.equal(result.cleanupPending, undefined, result.summary);
  assert(logs.some(line => line.includes('[remote-command] cancellation:')
    && line.includes('execution-cancelled-by-caller') && line.includes('"phase":"signal"')),
  'the controller must show the confirmed cancellation cause');
  assert.equal(fs.readFileSync(path.join(f.source, 'input.txt'), 'utf8'), 'original');
  assert.deepEqual(fs.readdirSync(f.stages), []);
});

test('paired command snapshot conflict preserves the user change and retains returned artifact', { timeout: 30_000 }, async t => {
  const f = await setup(t);
  const result = await f.adapter.run({ command: process.execPath, args: ['-e',
    `console.log('conflict-ready');setTimeout(()=>require('fs').writeFileSync('input.txt','remote'),150);`] }, {
    repoRoot: f.source, prompt: '', timeoutMs: 10_000, attempt: 1,
    log: line => { if (line.includes('conflict-ready')) fs.writeFileSync(path.join(f.source, 'input.txt'), 'user change'); },
  });
  assert.equal(result.ok, false); assert.equal(result.cleanupPending, undefined);
  assert.match(result.summary, /baseline changed/i);
  assert(result.artifactPath && fs.existsSync(result.artifactPath), 'complete rejected result must be retained');
  assert.equal(fs.readFileSync(path.join(f.source, 'input.txt'), 'utf8'), 'user change');
});

test('same workflow operation and attempt replays a completed command without another subprocess', { timeout: 30_000 }, async t => {
  const f = await setup(t), counter = path.join(f.root, 'invocations.txt');
  const invocation = { command: process.execPath, args: ['-e',
    `const fs=require('fs'),p=${JSON.stringify(counter)};const n=fs.existsSync(p)?Number(fs.readFileSync(p,'utf8'))+1:1;fs.writeFileSync(p,String(n));console.log('actual invocation '+n);`] };
  const input = { repoRoot: f.source, prompt: '', timeoutMs: 10_000, attempt: 1, operationId: 'durable-workflow-operation', log: () => {} };
  const first = await f.adapter.run(invocation, input);
  assert.equal(first.ok, true, first.summary);
  const replay = await f.adapter.run(invocation, input);
  assert.equal(replay.ok, true, replay.summary);
  assert.equal(replay.stdout, first.stdout);
  assert.equal(fs.readFileSync(counter, 'utf8'), '1');
});

test('proxy reports confirmed no invocation for a caller cancellation before submission', { timeout: 30_000 }, async t => {
  const f = await setup(t), input = new PassThrough(), output = new PassThrough();
  let wire = '';
  output.setEncoding('utf8'); output.on('data', chunk => { wire += chunk; });
  const proxy = runRemoteCommandProxy({ configFile: f.configFile, peerId: f.peerId,
    storeRoot: path.join(f.root, 'controller'), input, output });
  const requestId = 'cancel-before-submission';
  input.write(`${JSON.stringify({ type: 'start-command', protocol: 1, requestId, attempt: 1, timeoutMs: 10_000,
    snapshot: captureWorkspace(f.source), command: { command: process.execPath, args: ['-e', `require('fs').writeFileSync('unexpected.txt','started');`] } })}\n${JSON.stringify({ type: 'cancel', requestId })}\n`);
  assert.equal(await proxy, 1);
  const terminal = parseRemoteAgentFrame(JSON.parse(wire.trim()));
  assert.equal(terminal.type, 'result'); if (terminal.type !== 'result') return;
  assert.equal(terminal.result.ok, false); assert.equal(terminal.result.cleanupPending, undefined);
  assert.equal(terminal.result.summary, 'execution-cancelled-before-submit');
  assert.deepEqual(fs.readdirSync(path.join(f.root, 'helper', 'requests')), []);
  input.end(); output.end();
});
