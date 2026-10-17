import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';

import { buildClaudeCodeArgs, claudeCodeAdapter } from '../src/adapters/claudeCode';
import type { AgentRunInput } from '../src/agentAdapter';

const nativeSpawn = childProcess.spawn;

function input(overrides: Partial<AgentRunInput> = {}): AgentRunInput {
  return { prompt: 'Multiline task\n雪 "quotes" $value', repoRoot: process.cwd(), timeoutMs: 5000, attempt: 1, log: () => {}, ...overrides };
}

function installFakeEntry(t: TestContext): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-claude-adapter-'));
  fs.writeFileSync(path.join(root, 'claude.exe'), 'never executed');
  const previousPath = process.env.PATH; process.env.PATH = root;
  t.after(() => { if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath; fs.rmSync(root, { recursive: true, force: true }); });
}

function fixture(t: TestContext, events: unknown[], exitCode = 0) {
  const child = new childProcess.ChildProcess() as childProcess.ChildProcess & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough };
  Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  let prompt = '';
  child.stdin!.on('data', chunk => { prompt += chunk.toString(); });
  installFakeEntry(t);
  const spawn = t.mock.method(childProcess, 'spawn', (_command: string, _args: readonly string[], _options: childProcess.SpawnOptions) => {
    setImmediate(() => {
      for (const event of events) child.stdout!.write(`${JSON.stringify(event)}\n`);
      child.stderr!.write('diagnostic, not failure'); child.stdout!.end(); child.stderr!.end();
      child.emit('close', exitCode, null);
    });
    return child;
  });
  return { child, spawn, prompt: () => prompt };
}

test('Claude Code argv is one-shot JSON, bounded tools, existing auth, and optional model', () => {
  const args = buildClaudeCodeArgs({ model: 'sonnet' });
  assert(args.includes('--print')); assert(args.includes('--no-session-persistence'));
  assert(args.includes('--include-partial-messages'));
  assert.equal(args[args.indexOf('--output-format') + 1], 'stream-json');
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.equal(args[args.indexOf('--model') + 1], 'sonnet');
  assert.equal(args.includes('--bare'), false); assert.equal(args.includes('--dangerously-skip-permissions'), false);
  assert.equal(buildClaudeCodeArgs({}).includes('--model'), false);
});

test('Claude Code reports final cumulative modelUsage once and transports prompt on stdin', async t => {
  const f = fixture(t, [{ type: 'system', subtype: 'init', model: 'claude-sonnet' },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Finished 雪' }], usage: { input_tokens: 999 } } },
    { type: 'result', subtype: 'success', is_error: false, terminal_reason: 'completed', usage: { input_tokens: 999 }, modelUsage: {
      first: { inputTokens: 4, outputTokens: 3, cacheReadInputTokens: 1, thinkingTokens: 2 },
      second: { inputTokens: 7, outputTokens: 6, cacheReadInputTokens: 0 },
    } }]);
  const logs: string[] = [];
  const result = await claudeCodeAdapter.run(input({ log: line => logs.push(line) }));
  assert.equal(result.ok, true); assert.equal(f.prompt(), input().prompt);
  assert.deepEqual(result.usage, { inputTokens: 11, outputTokens: 9, cachedInputTokens: 1, reasoningOutputTokens: 2 });
  assert(logs.some(line => line.includes('Finished 雪')));
  const options = f.spawn.mock.calls[0]!.arguments[2];
  assert.equal(options.shell, false); assert.equal(options.cwd, process.cwd());
  assert.equal(options.detached, process.platform !== 'win32');
});

test('Claude Code preserves only explicitly reported fallback usage fields', async t => {
  fixture(t, [{ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 8, output_tokens: 2 } }]);
  assert.deepEqual((await claudeCodeAdapter.run(input())).usage, { inputTokens: 8, outputTokens: 2 });
});

for (const [label, events] of [
  ['error then success', [{ type: 'result', subtype: 'error_during_execution', is_error: true, usage: { input_tokens: 4 } },
    { type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 999 } }]],
  ['success then error', [{ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 4 } },
    { type: 'result', subtype: 'error_during_execution', is_error: true, usage: { input_tokens: 999 } }]],
  ['result then assistant', [{ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 4 } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'unexpected work after terminal' }] } }]],
] as const) {
  test(`Claude Code rejects ${label} and preserves the first terminal usage`, async t => {
    fixture(t, [...events]);
    const result = await claudeCodeAdapter.run(input());
    assert.equal(result.ok, false); assert.match(result.summary, /event after terminal result/);
    assert.deepEqual(result.usage, { inputTokens: 4 });
  });
}

for (const terminal of [undefined,
  { type: 'result', subtype: 'success', is_error: true },
  { type: 'result', subtype: 'error_max_turns', is_error: false },
  { type: 'result', subtype: 'success', is_error: false, terminal_reason: 'aborted_tools' },
  { type: 'result', subtype: 'success', is_error: false, permission_denials: [{ tool_name: 'Edit' }] },
]) {
  test(`Claude Code refuses incomplete/error terminal ${JSON.stringify(terminal)}`, async t => {
    fixture(t, terminal ? [terminal] : []);
    assert.equal((await claudeCodeAdapter.run(input())).ok, false);
  });
}

test('Claude Code cancellation and timeout never turn a late success into ok', async t => {
  installFakeEntry(t);
  for (const reason of ['cancelled', 'timeout'] as const) {
    const child = new childProcess.ChildProcess() as childProcess.ChildProcess & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough };
    Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    t.mock.method(childProcess, 'spawn', () => child);
    const controller = new AbortController();
    const run = claudeCodeAdapter.run(input({ timeoutMs: reason === 'timeout' ? 10 : 0, signal: controller.signal,
      log: line => {
        if (line.includes('killing child')) setImmediate(() => {
          child.stdout!.write('{"type":"result","subtype":"success","is_error":false}\n'); child.emit('close', 0, null);
        });
      } }));
    if (reason === 'cancelled') controller.abort();
    const result = await run;
    assert.equal(result.ok, false); assert.match(result.summary, new RegExp(reason));
  }
});

test('Claude Code pre-aborted execution never resolves or spawns a CLI', async t => {
  const controller = new AbortController(); controller.abort();
  const spawn = t.mock.method(childProcess, 'spawn', () => { throw new Error('must not spawn'); });
  const result = await claudeCodeAdapter.run(input({ signal: controller.signal }));
  assert.equal(result.ok, false); assert.equal(spawn.mock.callCount(), 0);
});

test('Claude Code uses real Node pipes and waits for close without invoking an agent CLI', async t => {
  installFakeEntry(t);
  let closed = false;
  t.mock.method(childProcess, 'spawn', (_command: string, _args: readonly string[], options: childProcess.SpawnOptions) => {
    const script = "let text=''; process.stdin.setEncoding('utf8'); process.stdin.on('data',chunk=>text+=chunk); process.stdin.on('end',()=>{ console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,result:text,usage:{input_tokens:2,output_tokens:1}})); });";
    const child = nativeSpawn(process.execPath, ['-e', script], options);
    child.once('close', () => { closed = true; });
    return child;
  });
  const logs: string[] = [];
  const result = await claudeCodeAdapter.run(input({ log: line => logs.push(line) }));
  assert.equal(result.ok, true); assert.equal(closed, true);
  assert(logs.some(line => line.includes('Multiline task 雪')));
  assert.deepEqual(result.usage, { inputTokens: 2, outputTokens: 1 });
});
