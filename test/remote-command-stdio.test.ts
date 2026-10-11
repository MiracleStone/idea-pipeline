import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';

import { runRemoteAgentStdio } from '../src/remote/stdio';
import { parseRemoteCommandRequest, parseRemoteAgentFrame } from '../src/remote/protocol';
import { captureWorkspace } from '../src/remote/workspace';
import { createRemoteCommandAdapter, remoteLaunchCommand } from '../src/remote/remoteAdapter';

function setup(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-command-stdio-'));
  const source = path.join(root, 'source'), stages = path.join(root, 'stages');
  fs.mkdirSync(source); fs.mkdirSync(stages); fs.writeFileSync(path.join(source, 'input.txt'), 'original');
  t.after(() => { assert.equal(path.dirname(root), os.tmpdir()); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, source, stages };
}

test('command protocol carries literal argv/stdin and rejects backend/env/cwd injection', t => {
  const f = setup(t);
  const request = { type: 'start-command', protocol: 1, requestId: 'test', timeoutMs: 3000, attempt: 1,
    snapshot: captureWorkspace(f.source), command: { command: process.execPath, args: ['-e', 'literal\n$()'], stdin: 'literal\u0000\n' } };
  assert.deepEqual(parseRemoteCommandRequest(request), request);
  for (const extra of [{ env: { API_KEY: 'not-forwarded' } }, { agent: 'codex' }, { cwd: '/other' }, { timeoutMs: 0 }]) {
    assert.throws(() => parseRemoteCommandRequest({ ...request, ...extra }));
  }
  assert.throws(() => parseRemoteCommandRequest({ ...request, command: { ...request.command, shell: true } }));
  assert.throws(() => parseRemoteAgentFrame({ type: 'result', protocol: 1, requestId: 'test', sequence: 1,
    baseSnapshotHash: request.snapshot.hash, changes: [], result: { ok: true, exitCode: 0, summary: '', durationMs: 1, stdout: 4 } }));
});

test('helper executes a generic Node command and returns stdout, stderr and actual workspace edits', async t => {
  const f = setup(t), input = new PassThrough(), output = new PassThrough();
  const frames: unknown[] = [];
  let pending = '';
  output.setEncoding('utf8');
  output.on('data', (chunk: string) => { pending += chunk; let newline;
    while ((newline = pending.indexOf('\n')) !== -1) { const frame = JSON.parse(pending.slice(0, newline)); pending = pending.slice(newline + 1);
      frames.push(frame); if (frame.type === 'result') input.end(); }
  });
  const snapshot = captureWorkspace(f.source);
  const execution = runRemoteAgentStdio({ input, output, workspaceRoot: f.stages, heartbeatMs: 20 });
  const script = `let data='';process.stdin.setEncoding('utf8');process.stdin.on('data',c=>data+=c);process.stdin.on('end',()=>{require('fs').writeFileSync('output.txt',data);process.stdout.write('actual stdout 雪');process.stderr.write('actual stderr');});`;
  input.write(`${JSON.stringify({ type: 'start-command', protocol: 1, requestId: 'generic', timeoutMs: 3000, attempt: 1,
    snapshot, command: { command: process.execPath, args: ['-e', script], stdin: 'literal $()\n\u0000' } })}\n`);
  assert.equal(await execution, 0);
  const terminal = frames.map(parseRemoteAgentFrame).at(-1)!;
  assert.equal(terminal.type, 'result'); if (terminal.type !== 'result') return;
  assert.equal(terminal.result.stdout, 'actual stdout 雪'); assert.equal(terminal.result.stderr, 'actual stderr');
  assert.equal(terminal.result.usage, undefined);
  assert.equal(Buffer.from(terminal.changes.find(change => change.path === 'output.txt')!.file!.content, 'base64').toString(), 'literal $()\n\u0000');
  assert.equal(terminal.baseSnapshotHash, snapshot.hash);
  assert.deepEqual(fs.readdirSync(f.stages), []);
});

test('remote command adapter streams live progress and applies validated changes through a real subprocess', async t => {
  const f = setup(t), messages: string[] = [];
  const adapter = createRemoteCommandAdapter({ targetName: 'command-test', target: { type: 'command', command: process.execPath,
    args: ['--require', path.join(__dirname, 'fixtures/register-typescript.cjs'), path.join(__dirname, 'fixtures/remote-command-helper.fixture.ts'), f.stages] } });
  const script = `console.log('started');setTimeout(()=>{require('fs').writeFileSync('input.txt','updated');console.log('finished');},120);`;
  const result = await adapter.run({ command: process.execPath, args: ['-e', script] }, {
    repoRoot: f.source, prompt: '', attempt: 1, timeoutMs: 5000, log: line => messages.push(line),
  });
  assert.equal(result.ok, true, result.summary); assert.equal(result.stdout, 'started\nfinished\n');
  assert(messages.some(line => line.includes('started'))); assert(messages.some(line => line.includes('still running')));
  assert.equal(fs.readFileSync(path.join(f.source, 'input.txt'), 'utf8'), 'updated');
});

test('remote generic command cancellation waits for termination and preserves the local snapshot', async t => {
  const f = setup(t), controller = new AbortController();
  const adapter = createRemoteCommandAdapter({ targetName: 'cancel-test', target: { type: 'command', command: process.execPath,
    args: ['--require', path.join(__dirname, 'fixtures/register-typescript.cjs'), path.join(__dirname, 'fixtures/remote-command-helper.fixture.ts'), f.stages] } });
  const result = await adapter.run({ command: process.execPath, args: ['-e', `require('fs').writeFileSync('input.txt','unapplied');console.log('cancel-ready');setInterval(()=>{},1000);`] }, {
    repoRoot: f.source, prompt: '', attempt: 1, timeoutMs: 5000, signal: controller.signal,
    log: line => { if (line.includes('cancel-ready')) controller.abort(); },
  });
  assert.equal(result.ok, false); assert.equal(result.cleanupPending, undefined);
  assert.equal(fs.readFileSync(path.join(f.source, 'input.txt'), 'utf8'), 'original');
});

test('agent-link target resolves a fixed proxy command without placing workflow command data in argv', () => {
  const launch = remoteLaunchCommand({ type: 'agent-link', configFile: 'controller.json', peerId: 'paired-peer', storeDir: 'private-store' });
  assert.equal(launch.command, process.execPath);
  assert(launch.args[0]!.endsWith('remote-command-proxy.cjs'));
  assert.equal(launch.args.includes('--peer'), true);
  assert.throws(() => remoteLaunchCommand({ type: 'agent-link', configFile: '', peerId: 'paired-peer' }));
});
