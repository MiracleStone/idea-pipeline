import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';

import type { AgentRunInput } from '../src/agentAdapter';
import { buildPiArgs, piAdapter } from '../src/adapters/pi';

const nativeSpawn = childProcess.spawn;

function input(overrides: Partial<AgentRunInput> = {}): AgentRunInput {
  return { prompt: 'Task\nwith 雪 and "quotes"', repoRoot: process.cwd(), timeoutMs: 5000, attempt: 1, log: () => {}, ...overrides };
}
function installFakeEntry(t: TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-pi-adapter-'));
  const executable = path.join(root, 'pi.exe'); fs.writeFileSync(executable, 'never executed');
  const previousPath = process.env.PATH; process.env.PATH = root;
  t.after(() => { if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath; fs.rmSync(root, { recursive: true, force: true }); });
  return process.platform === 'win32' ? executable : 'pi';
}
function assistant(stopReason = 'stop', usage: Record<string, number> = { input: 3, output: 2 }): Record<string, unknown> {
  return { role: 'assistant', content: [{ type: 'text', text: 'Done 雪\u2028still one event' }], stopReason, usage };
}
function fixture(t: TestContext, events: unknown[], exitCode = 0, stderr = 'diagnostic, not failure') {
  const child = new childProcess.ChildProcess() as childProcess.ChildProcess & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough };
  Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  let prompt = '';
  child.stdin!.on('data', chunk => { prompt += chunk.toString(); });
  const executable = installFakeEntry(t);
  const spawn = t.mock.method(childProcess, 'spawn', (_command: string, _args: readonly string[], _options: childProcess.SpawnOptions) => {
    setImmediate(() => {
      const bytes = Buffer.from(events.map(event => JSON.stringify(event)).join('\n') + '\n');
      for (let index = 0; index < bytes.length; index += 7) child.stdout!.write(bytes.subarray(index, index + 7));
      const diagnosticBytes = Buffer.from(stderr);
      for (let index = 0; index < diagnosticBytes.length; index += 7) child.stderr!.write(diagnosticBytes.subarray(index, index + 7));
      child.stdout!.end(); child.stderr!.end(); child.emit('close', exitCode, null);
    });
    return child;
  });
  return { child, spawn, executable, prompt: () => prompt };
}

test('pi requests one-shot JSON with no saved session and provider-qualified model', () => {
  assert.deepEqual(buildPiArgs({ model: 'anthropic/claude-sonnet' }), ['--print', '--mode', 'json', '--no-session', '--model', 'anthropic/claude-sonnet']);
  assert.equal(buildPiArgs({}).includes('--model'), false);
  assert.equal(buildPiArgs({ env: { NOMI_IDEA_PIPELINE_PI_NO_EXTENSIONS: '1' } }).includes('--no-extensions'), true);
  assert.equal(buildPiArgs({ env: { NOMI_IDEA_PIPELINE_PI_NO_EXTENSIONS: '0' } }).includes('--no-extensions'), false);
});

test('pi exposes a real credential startup failure without mistaking ordinary stderr for failure', async t => {
  fixture(t, [{ type: 'session', version: 3 }], 1, "Credential store read failed for openai-codex: EPERM: operation not permitted, mkdir 'auth.json.lock'\n");
  const result = await piAdapter.run(input());
  assert.equal(result.ok, false);
  assert.match(result.summary, /Credential store read failed for openai-codex: EPERM/);
});

test('pi counts authoritative assistant messages once, never delta snapshots or agent_end repeats', async t => {
  const first = assistant('toolUse', { input: 4, output: 2, cacheRead: 1 });
  const last = assistant('stop', { input: 7, output: 5, cacheRead: 0, reasoning: 3 });
  const f = fixture(t, [{ type: 'session', version: 3 }, { type: 'agent_start' },
    { type: 'message_update', usage: { input: 999, output: 999 }, assistantMessageEvent: { type: 'text_delta', delta: 'ignored' } },
    { type: 'message_end', message: first }, { type: 'tool_execution_start', toolName: 'edit' },
    { type: 'tool_execution_end', toolName: 'edit', isError: false }, { type: 'message_end', message: last },
    { type: 'agent_end', messages: [first, last], willRetry: false }, { type: 'agent_settled' }]);
  const logs: string[] = [];
  const result = await piAdapter.run(input({ log: line => logs.push(line) }));
  assert.equal(result.ok, true); assert(f.prompt().startsWith(input().prompt + '\n\n'));
  assert.deepEqual(result.usage, { inputTokens: 11, outputTokens: 7, cachedInputTokens: 1, reasoningOutputTokens: 3 });
  assert(logs.some(line => line.includes('Done 雪')));
  const call = f.spawn.mock.calls[0]!.arguments;
  assert.equal(call[0], f.executable); assert.equal(call[1][0], '--print');
  assert.equal(call[2].shell, false); assert.equal(call[2].cwd, process.cwd());
});

for (const stopReason of ['error', 'aborted', 'length', 'toolUse', 'pending']) {
  test(`pi refuses exit-0 final assistant ${stopReason}`, async t => {
    fixture(t, [{ type: 'agent_start' }, { type: 'message_end', message: assistant(stopReason) },
      { type: 'agent_end', willRetry: false }, { type: 'agent_settled' }]);
    assert.equal((await piAdapter.run(input())).ok, false);
  });
}

test('pi evaluates successful retry only after the final run, with usage from both reported messages', async t => {
  fixture(t, [{ type: 'agent_start' }, { type: 'message_end', message: assistant('error') },
    { type: 'agent_end', willRetry: true }, { type: 'auto_retry_start' }, { type: 'agent_start' },
    { type: 'message_end', message: assistant('stop') }, { type: 'agent_end', willRetry: false }, { type: 'agent_settled' }]);
  const result = await piAdapter.run(input());
  assert.equal(result.ok, true); assert.deepEqual(result.usage, { inputTokens: 6, outputTokens: 4 });
});

test('pi cannot treat pending retry or a missing agent_end as completed', async t => {
  fixture(t, [{ type: 'message_end', message: assistant() }, { type: 'agent_end', willRetry: true }]);
  assert.equal((await piAdapter.run(input())).ok, false);
});

test('pi cannot reuse an earlier successful message when the last automatic run has no assistant', async t => {
  fixture(t, [{ type: 'agent_start' }, { type: 'message_end', message: assistant() }, { type: 'agent_end', willRetry: true },
    { type: 'agent_start' }, { type: 'auto_retry_end', success: false, finalError: 'failed' }, { type: 'agent_end', willRetry: false }, { type: 'agent_settled' }]);
  assert.equal((await piAdapter.run(input())).ok, false);
});

test('pi cancellation and timeout fail even when child finally closes with exit 0', async t => {
  installFakeEntry(t);
  for (const reason of ['cancelled', 'timeout'] as const) {
    const child = new childProcess.ChildProcess() as childProcess.ChildProcess & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough };
    Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    t.mock.method(childProcess, 'spawn', () => child);
    const controller = new AbortController();
    const run = piAdapter.run(input({ timeoutMs: reason === 'timeout' ? 10 : 0, signal: controller.signal,
      log: line => {
        if (line.includes('killing child')) setImmediate(() => {
          child.stdout!.write(`${JSON.stringify({ type: 'message_end', message: assistant() })}\n{"type":"agent_end"}\n`);
          child.emit('close', 0, null);
        });
      } }));
    if (reason === 'cancelled') controller.abort();
    const result = await run; assert.equal(result.ok, false); assert.match(result.summary, new RegExp(reason));
  }
});

test('pi pre-aborted execution never spawns or fabricates usage', async t => {
  const controller = new AbortController(); controller.abort();
  const spawn = t.mock.method(childProcess, 'spawn', () => { throw new Error('must not spawn'); });
  const result = await piAdapter.run(input({ signal: controller.signal }));
  assert.equal(result.ok, false); assert.equal(spawn.mock.callCount(), 0); assert.equal(result.usage, undefined);
});

test('pi consumes real Node JSONL pipes with split bytes and waits for child close', async t => {
  installFakeEntry(t);
  let closed = false;
  t.mock.method(childProcess, 'spawn', (_command: string, _args: readonly string[], options: childProcess.SpawnOptions) => {
    const script = "let text=''; process.stdin.setEncoding('utf8'); process.stdin.on('data',chunk=>text+=chunk); process.stdin.on('end',()=>{ const messages=[{type:'agent_start'},{type:'message_end',message:{role:'assistant',content:[{type:'text',text}],stopReason:'stop',usage:{input:2,output:1}}},{type:'agent_end',willRetry:false},{type:'agent_settled'}]; const bytes=Buffer.from(messages.map(message=>JSON.stringify(message)).join('\\n')+'\\n'); for(let index=0;index<bytes.length;index+=3) process.stdout.write(bytes.subarray(index,index+3)); });";
    const child = nativeSpawn(process.execPath, ['-e', script], options);
    child.once('close', () => { closed = true; });
    return child;
  });
  const logs: string[] = [];
  const result = await piAdapter.run(input({ log: line => logs.push(line) }));
  assert.equal(result.ok, true); assert.equal(closed, true);
  assert(logs.some(line => line.includes('Task with 雪')));
  assert.deepEqual(result.usage, { inputTokens: 2, outputTokens: 1 });
});
