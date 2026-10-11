import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';

import type { AgentAdapter, AgentRunResult } from '../src/agentAdapter';
import {
  MAX_REMOTE_FRAME_BYTES, parseRemoteAgentFrame, parseRemoteAgentRequest, sanitizeRemoteEnvironment,
  type RemoteAgentFrame, type RemoteAgentRequest, type RemoteAgentResultFrame,
} from '../src/remote/protocol';
import { runRemoteAgentStdio } from '../src/remote/stdio';
import { captureWorkspace } from '../src/remote/workspace';

const success: AgentRunResult = { ok: true, exitCode: 0, durationMs: 1, summary: 'stage complete' };

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((accept) => { resolve = accept; });
  return { promise, resolve };
}

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-remote-stdio-test-'));
  const source = path.join(root, 'source');
  const workers = path.join(root, 'workers');
  fs.mkdirSync(source);
  fs.mkdirSync(workers);
  fs.writeFileSync(path.join(source, 'source.txt'), 'original source');
  fs.writeFileSync(path.join(source, 'obsolete.txt'), 'remove this');
  // The callback runs only after the helper has awaited its actual adapter.
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const request: RemoteAgentRequest = { type: 'start', protocol: 1, requestId: 'test-request', agent: 'mock',
    prompt: 'Original task with /caller/absolute/path retained.', timeoutMs: 1000, attempt: 2,
    model: 'remote-model', stage: 'dispatch', snapshot: captureWorkspace(source),
    env: { NOMI_IDEA_PIPELINE_AUTHOR_WORKER: '1' } };
  return { root, source, workers, request };
}

function streams() {
  const input = new PassThrough();
  const output = new PassThrough();
  const frames: RemoteAgentFrame[] = [];
  let pending = '';
  output.on('data', (chunk: Buffer) => {
    pending += chunk.toString('utf8');
    let newline: number;
    while ((newline = pending.indexOf('\n')) >= 0) {
      frames.push(parseRemoteAgentFrame(JSON.parse(pending.slice(0, newline))));
      pending = pending.slice(newline + 1);
    }
  });
  return { input, output, frames, send: (value: unknown) => input.write(`${JSON.stringify(value)}\n`) };
}

function terminal(frames: RemoteAgentFrame[]): RemoteAgentResultFrame {
  const results = frames.filter((frame): frame is RemoteAgentResultFrame => frame.type === 'result');
  assert.equal(results.length, 1, 'the helper emits exactly one terminal frame');
  assert.equal(frames.at(-1), results[0]);
  assert.deepEqual(frames.map((frame) => frame.sequence), frames.map((_, index) => index + 1));
  return results[0]!;
}

test('stdio runs one isolated stage, streams logs and heartbeat before completion, and returns its workspace delta', { timeout: 3000 }, async (t) => {
  const data = fixture(t);
  const channel = streams();
  const entered = deferred<string>();
  const release = deferred();
  const heartbeat = deferred();
  channel.output.on('data', () => {
    if (channel.frames.some((frame) => frame.type === 'progress' && frame.message === 'Remote agent is still running')) heartbeat.resolve();
  });
  const usage = { inputTokens: 10, cachedInputTokens: 3, outputTokens: 4, reasoningOutputTokens: 2 };
  const adapter: AgentAdapter = { id: 'mock', run: async (input) => {
    assert.notEqual(input.repoRoot, data.source);
    assert.equal(fs.readFileSync(path.join(input.repoRoot, 'source.txt'), 'utf8'), 'original source');
    assert.equal(input.prompt.endsWith(data.request.prompt), true);
    assert.match(input.prompt, /caller workspace paths relative to this directory/);
    assert.equal(input.isolatedWorkspace, true);
    assert.equal(input.stage, 'dispatch');
    assert.equal(input.model, 'remote-model');
    assert.equal(input.attempt, 2);
    assert.deepEqual(input.env, { NOMI_IDEA_PIPELINE_AUTHOR_WORKER: '1' });
    input.log('real agent progress 世界');
    entered.resolve(input.repoRoot);
    await release.promise;
    fs.writeFileSync(path.join(input.repoRoot, 'source.txt'), 'remote edit');
    fs.writeFileSync(path.join(input.repoRoot, 'binary.bin'), Buffer.from([0, 255, 42]));
    fs.unlinkSync(path.join(input.repoRoot, 'obsolete.txt'));
    return { ...success, usage };
  } };
  const completion = runRemoteAgentStdio({ ...channel, workspaceRoot: data.workers, adapterFor: () => adapter, heartbeatMs: 5 });
  channel.send(data.request);
  const workspace = await entered.promise;
  await heartbeat.promise;
  assert.equal(channel.frames.some((frame) => frame.type === 'progress' && frame.message === 'real agent progress 世界'), true);
  assert.equal(channel.frames.some((frame) => frame.type === 'result'), false);
  release.resolve();
  assert.equal(await completion, 0);
  const frame = terminal(channel.frames);
  assert.equal(frame.baseSnapshotHash, data.request.snapshot.hash);
  assert.deepEqual(frame.result.usage, usage);
  assert.deepEqual(frame.changes.map((change) => change.path).sort(), ['binary.bin', 'obsolete.txt', 'source.txt']);
  assert.equal(frame.changes.find((change) => change.path === 'obsolete.txt')?.file, null);
  assert.deepEqual(Buffer.from(frame.changes.find((change) => change.path === 'binary.bin')!.file!.content, 'base64'), Buffer.from([0, 255, 42]));
  assert.equal(fs.readFileSync(path.join(data.source, 'source.txt'), 'utf8'), 'original source');
  assert.equal(fs.existsSync(workspace), false);
  assert.deepEqual(fs.readdirSync(data.workers), []);
  channel.input.destroy();
  channel.output.destroy();
});

test('a blocked progress transport has a bounded queue and cancels without emitting a sequence gap', { timeout: 5000 }, async (t) => {
  const data = fixture(t);
  const channel = streams();
  let aborted = false;
  const completion = runRemoteAgentStdio({ ...channel, workspaceRoot: data.workers, adapterFor: () => ({ id: 'mock', run: async (input) => {
    for (let index = 0; index < 400; index++) input.log('x'.repeat(16 * 1024));
    aborted = input.signal!.aborted;
    return success;
  } }) });
  channel.send(data.request);
  assert.equal(await completion, 1);
  assert.equal(aborted, true);
  const frame = terminal(channel.frames);
  assert.match(frame.result.summary, /bounded transport queue/);
  assert.deepEqual(frame.changes, []);
  assert.ok(channel.frames.length < 400);
});

test('cancel is delivered to the actual adapter and helper waits for it to exit before cleaning up', { timeout: 3000 }, async (t) => {
  const data = fixture(t);
  const channel = streams();
  const entered = deferred<string>();
  const cancelled = deferred();
  const release = deferred();
  let settled = false;
  const completion = runRemoteAgentStdio({ ...channel, workspaceRoot: data.workers, adapterFor: () => ({ id: 'mock', run: async (input) => {
    input.signal!.addEventListener('abort', () => cancelled.resolve(), { once: true });
    entered.resolve(input.repoRoot);
    await release.promise;
    fs.writeFileSync(path.join(input.repoRoot, 'late.txt'), 'must not transfer');
    return success;
  } }) });
  void completion.then(() => { settled = true; });
  channel.send(data.request);
  const workspace = await entered.promise;
  channel.send({ type: 'cancel', requestId: data.request.requestId });
  await cancelled.promise;
  assert.equal(settled, false);
  assert.equal(fs.existsSync(workspace), true);
  release.resolve();
  assert.equal(await completion, 1);
  const frame = terminal(channel.frames);
  assert.equal(frame.result.ok, false);
  assert.match(frame.result.summary, /cancelled by caller/);
  assert.deepEqual(frame.changes, []);
  assert.equal(fs.existsSync(workspace), false);
});

test('stdin EOF cancels an in-flight stage and cannot certify an ignoring adapter as successful', { timeout: 3000 }, async (t) => {
  const data = fixture(t);
  const channel = streams();
  const entered = deferred();
  const cancelled = deferred();
  const completion = runRemoteAgentStdio({ ...channel, workspaceRoot: data.workers, adapterFor: () => ({ id: 'mock', run: async (input) => {
    input.signal!.addEventListener('abort', () => cancelled.resolve(), { once: true });
    entered.resolve();
    await cancelled.promise;
    return success;
  } }) });
  channel.send(data.request);
  await entered.promise;
  channel.input.end();
  assert.equal(await completion, 1);
  const frame = terminal(channel.frames);
  assert.match(frame.result.summary, /disconnected/);
  assert.deepEqual(frame.changes, []);
  assert.deepEqual(fs.readdirSync(data.workers), []);
});

test('caller closing stdin after receiving the terminal result does not cancel a completed stage', { timeout: 3000 }, async (t) => {
  const data = fixture(t);
  const channel = streams();
  channel.output.on('data', () => {
    if (channel.frames.at(-1)?.type === 'result') channel.input.end();
  });
  const completion = runRemoteAgentStdio({ ...channel, workspaceRoot: data.workers,
    adapterFor: () => ({ id: 'mock', run: async () => success }) });
  // Zero preserves the caller's intentionally uncapped model invocation.
  channel.send({ ...data.request, timeoutMs: 0 });
  assert.equal(await completion, 0);
  assert.equal(terminal(channel.frames).result.ok, true);
});

test('a real helper process handles SIGTERM by draining its adapter before cleanup and terminal output',
  { timeout: 5000, skip: process.platform === 'win32' }, async (t) => {
    // Windows child.kill(SIGTERM) terminates immediately rather than delivering
    // a catchable POSIX signal; this check targets the SSH Unix shell boundary.
    const data = fixture(t);
    const script = [
      "const fs = require('node:fs');",
      'const transform = require(process.argv[1]);',
      "require.extensions['.ts'] = (module, filename) => module._compile(transform.process(fs.readFileSync(filename, 'utf8'), filename).code, filename);",
      'const { runRemoteAgentStdio } = require(process.argv[2]);',
      'runRemoteAgentStdio({ workspaceRoot: process.argv[3], adapterFor: () => ({',
      "id: 'mock', async run(input) {",
      "input.log('signal fixture entered');",
      "await new Promise(resolve => input.signal.addEventListener('abort', () => { input.log('signal fixture aborted'); setTimeout(resolve, 25); }, { once: true }));",
      "input.log('signal fixture exited');",
      "return { ok: true, exitCode: 0, durationMs: 1, summary: 'adapter drained' };",
      '} }) }).then(code => { process.exitCode = code; process.stdin.pause(); });',
    ].join('\n');
    const child = spawn(process.execPath, ['-e', script,
      path.resolve(__dirname, '../scripts/prebuilt-test-transform.cjs'),
      path.resolve(__dirname, '../src/remote/stdio.ts'), data.workers], { stdio: ['pipe', 'pipe', 'pipe'] });
    t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
    const frames: RemoteAgentFrame[] = [];
    let pending = '';
    let diagnostics = '';
    let sent = false;
    child.stdout.on('data', (chunk: Buffer) => {
      pending += chunk.toString('utf8');
      let newline: number;
      while ((newline = pending.indexOf('\n')) >= 0) {
        const frame = parseRemoteAgentFrame(JSON.parse(pending.slice(0, newline)));
        pending = pending.slice(newline + 1);
        frames.push(frame);
        if (frame.type === 'progress' && frame.message === 'signal fixture entered' && !sent) {
          sent = true;
          child.kill('SIGTERM');
        }
        if (frame.type === 'result') child.stdin.end();
      }
    });
    child.stderr.on('data', (chunk: Buffer) => { diagnostics += chunk.toString('utf8'); });
    const closed = new Promise<number | null>((resolve, reject) => {
      child.once('close', resolve);
      child.once('error', reject);
    });
    child.stdin.write(`${JSON.stringify({ ...data.request, timeoutMs: 3000 })}\n`);
    assert.equal(await closed, 1, diagnostics);
    const result = terminal(frames);
    assert.match(result.result.summary, /received SIGTERM/);
    const messages = frames.filter((frame) => frame.type === 'progress').map((frame) => frame.message);
    assert.equal(messages.includes('signal fixture aborted'), true);
    assert.equal(messages.includes('signal fixture exited'), true);
    assert.equal(messages.indexOf('signal fixture aborted') < messages.indexOf('signal fixture exited'), true);
    assert.deepEqual(fs.readdirSync(data.workers), []);
  });

test('helper timeout aborts the adapter, retains ownership until it exits, and discards incomplete output', { timeout: 3000 }, async (t) => {
  const data = fixture(t);
  const channel = streams();
  const timedOut = deferred();
  const release = deferred();
  let settled = false;
  const completion = runRemoteAgentStdio({ ...channel, workspaceRoot: data.workers, adapterFor: () => ({ id: 'mock', run: async (input) => {
    input.signal!.addEventListener('abort', () => timedOut.resolve(), { once: true });
    await release.promise;
    return success;
  } }) });
  void completion.then(() => { settled = true; });
  channel.send({ ...data.request, timeoutMs: 30 });
  await timedOut.promise;
  assert.equal(settled, false);
  assert.equal(fs.readdirSync(data.workers).length, 1);
  release.resolve();
  assert.equal(await completion, 1);
  assert.match(terminal(channel.frames).result.summary, /timeout after 30ms/);
  assert.deepEqual(terminal(channel.frames).changes, []);
});

test('malformed requests, unsupported environment flags and duplicate starts produce one failed result without credentials', { timeout: 3000 }, async (t) => {
  const data = fixture(t);
  for (const invalid of [
    { ...data.request, protocol: 9 },
    { ...data.request, env: { CODEX_API_KEY: 'private-credential' } },
    { ...data.request, repoRoot: '/caller/local/path' },
  ]) {
    const channel = streams();
    let calls = 0;
    const completion = runRemoteAgentStdio({ ...channel, workspaceRoot: data.workers, adapterFor: () => ({ id: 'mock', run: async () => { calls++; return success; } }) });
    channel.send(invalid);
    assert.equal(await completion, 1);
    const frame = terminal(channel.frames);
    assert.equal(calls, 0);
    assert.equal(frame.result.ok, false);
    assert.equal(frame.result.summary.includes('private-credential'), false);
  }
  const channel = streams();
  let calls = 0;
  const completion = runRemoteAgentStdio({ ...channel, workspaceRoot: data.workers, adapterFor: () => ({ id: 'mock', run: async () => { calls++; return success; } }) });
  channel.input.write(`${JSON.stringify(data.request)}\n${JSON.stringify(data.request)}\n`);
  assert.equal(await completion, 1);
  assert.equal(calls, 0);
  assert.match(terminal(channel.frames).result.summary, /exactly one start/);
});

test('ordinary failed adapter results preserve a complete reviewable delta, while exceptions discard it', { timeout: 3000 }, async (t) => {
  const data = fixture(t);
  for (const throws of [false, true]) {
    const channel = streams();
    const completion = runRemoteAgentStdio({ ...channel, workspaceRoot: data.workers, adapterFor: () => ({ id: 'mock', run: async (input) => {
      fs.writeFileSync(path.join(input.repoRoot, 'source.txt'), 'partial agent edit');
      if (throws) throw new Error('adapter threw');
      return { ...success, ok: false, exitCode: 2, summary: 'normal failure' };
    } }) });
    channel.send(data.request);
    assert.equal(await completion, 1);
    const frame = terminal(channel.frames);
    assert.equal(frame.changes.length, throws ? 0 : 1);
    assert.equal(frame.result.summary, throws ? 'adapter threw' : 'normal failure');
    assert.deepEqual(fs.readdirSync(data.workers), []);
  }
});

test('an unconfirmed process termination retains its workspace and never inspects or transfers its files', { timeout: 3000 }, async (t) => {
  const data = fixture(t);
  for (const cancelled of [false, true]) {
    const channel = streams();
    const entered = deferred<string>();
    const release = deferred();
    const completion = runRemoteAgentStdio({ ...channel, workspaceRoot: data.workers, adapterFor: () => ({ id: 'mock', run: async (input) => {
      fs.writeFileSync(path.join(input.repoRoot, 'source.txt'), 'still owned by an unconfirmed process');
      entered.resolve(input.repoRoot);
      await release.promise;
      return { ...success, cleanupPending: true };
    } }) });
    channel.send(data.request);
    const workspace = await entered.promise;
    if (cancelled) channel.send({ type: 'cancel', requestId: data.request.requestId });
    release.resolve();
    assert.equal(await completion, 1);
    const frame = terminal(channel.frames);
    assert.equal(frame.result.ok, false);
    assert.equal(frame.result.cleanupPending, true);
    assert.match(frame.result.summary, /workspace retained because process termination is unconfirmed/);
    assert.equal(frame.result.summary.includes(workspace), true);
    assert.deepEqual(frame.changes, []);
    assert.equal(fs.readFileSync(path.join(workspace, 'source.txt'), 'utf8'), 'still owned by an unconfirmed process');
  }
});

test('bounded input rejects an oversized frame before parsing or starting an adapter', { timeout: 3000 }, async (t) => {
  const data = fixture(t);
  const channel = streams();
  let calls = 0;
  const completion = runRemoteAgentStdio({ ...channel, workspaceRoot: data.workers, adapterFor: () => ({ id: 'mock', run: async () => { calls++; return success; } }) });
  channel.input.write(Buffer.alloc(MAX_REMOTE_FRAME_BYTES + 1, 32));
  assert.equal(await completion, 1);
  assert.equal(calls, 0);
  assert.match(terminal(channel.frames).result.summary, /input frame exceeds size limit/);
});

test('split UTF-8 JSONL requests and multiple control frames retain protocol framing', { timeout: 3000 }, async (t) => {
  const data = fixture(t);
  const channel = streams();
  const request = { ...data.request, prompt: '保留分段中文任务' };
  const completion = runRemoteAgentStdio({ ...channel, workspaceRoot: data.workers, adapterFor: () => ({ id: 'mock', run: async (input) => {
    assert.equal(input.prompt.endsWith(request.prompt), true);
    return success;
  } }) });
  const bytes = Buffer.from(`${JSON.stringify(request)}\r\n`);
  for (let offset = 0; offset < bytes.length; offset += 7) channel.input.write(bytes.subarray(offset, offset + 7));
  assert.equal(await completion, 0);
  assert.equal(terminal(channel.frames).result.ok, true);
});

test('protocol filters caller credentials and validates stage, snapshot and terminal usage', (t) => {
  const data = fixture(t);
  assert.deepEqual(sanitizeRemoteEnvironment({ CODEX_API_KEY: 'secret', TOKEN: 'secret', NOMI_IDEA_PIPELINE_AUTHOR_WORKER: '1' }), { NOMI_IDEA_PIPELINE_AUTHOR_WORKER: '1' });
  assert.equal(sanitizeRemoteEnvironment({ CODEX_API_KEY: 'secret' }), undefined);
  const subscriptionFlag = { NOMI_IDEA_PIPELINE_SUBSCRIPTION_ONLY: '1' };
  assert.deepEqual(sanitizeRemoteEnvironment({ ...subscriptionFlag, OPENAI_API_KEY: 'secret' }), subscriptionFlag);
  assert.deepEqual(parseRemoteAgentRequest({ ...data.request, env: subscriptionFlag }).env, subscriptionFlag);
  assert.throws(() => parseRemoteAgentRequest({ ...data.request,
    env: { NOMI_IDEA_PIPELINE_SUBSCRIPTION_ONLY: '0' } }), /not allowed/);
  assert.throws(() => parseRemoteAgentRequest({ ...data.request, stage: 'done' }), /Unknown remote agent stage/);
  assert.throws(() => parseRemoteAgentRequest({ ...data.request, snapshot: { ...data.request.snapshot, hash: '0'.repeat(64) } }));
  assert.throws(() => parseRemoteAgentFrame({ type: 'result', protocol: 1, requestId: 'request', sequence: 1,
    baseSnapshotHash: data.request.snapshot.hash, changes: [], result: { ...success, usage: { inputTokens: -1 } } }));
  assert.throws(() => parseRemoteAgentFrame({ type: 'result', protocol: 1, requestId: 'request', sequence: 1,
    baseSnapshotHash: data.request.snapshot.hash, changes: [], result: { ...success, cleanupPending: true } }), /confirmed agent termination/);
  assert.doesNotThrow(() => parseRemoteAgentFrame({ type: 'result', protocol: 1, requestId: 'request', sequence: 1,
    baseSnapshotHash: data.request.snapshot.hash, changes: [], result: { ...success, usage: { inputTokens: 1, outputTokens: 2 } } }));
});
