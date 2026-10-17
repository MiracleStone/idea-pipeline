import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { copilotAdapter } from '../src/adapters/copilot';

const nativeSpawn = childProcess.spawn;
async function run(t: TestContext, stdout: string, exitCode: number, stderr = '') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-copilot-diagnostic-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'copilot.exe'), 'fixture');
  const logs: string[] = [], chunks: { stream: string; text: string }[] = [];
  t.mock.method(childProcess, 'spawn', (_command: string, _args: readonly string[], options: childProcess.SpawnOptions) => {
    const script = `const bytes=Buffer.from(${JSON.stringify(stdout)});for(let i=0;i<bytes.length;i+=7)process.stdout.write(bytes.subarray(i,i+7));process.stderr.write(${JSON.stringify(stderr)});process.exitCode=${exitCode};`;
    return nativeSpawn(process.execPath, ['-e', script], { ...options, shell: false });
  });
  const result = await copilotAdapter.run({ repoRoot: root, env: { PATH: root }, prompt: 'fixture gpt-5.4', timeoutMs: 5000, attempt: 1,
    log: message => logs.push(message), onOutput: chunk => chunks.push(chunk) });
  assert.equal(chunks.filter(chunk => chunk.stream === 'stdout').map(chunk => chunk.text).join(''), stdout);
  assert.equal(chunks.filter(chunk => chunk.stream === 'stderr').map(chunk => chunk.text).join(''), stderr);
  return { result, logs };
}

test('Copilot actual model comes only from session metadata and first query error survives later persistence errors', async t => {
  const events = [{ type: 'user.message', data: { content: 'Please use gpt-5.4' } },
    { type: 'session.tools_updated', data: { model: 'MiniMax-M3' } },
    { type: 'session.error', data: { errorType: 'query', message: 'I/O error: access denied (os 5) 雪' } },
    { type: 'result', usage: { totalApiDurationMs: 0 }, exitCode: 1 },
    { type: 'session.error', data: { errorType: 'persistence', message: 'later persistence failure' } }];
  const { result, logs } = await run(t, events.map(event => JSON.stringify(event)).join('\n'), 1);
  assert.equal(result.ok, false); assert.match(result.summary, /I\/O error: access denied \(os 5\) 雪/);
  assert.equal(result.summary.includes('later persistence failure'), false);
  assert.deepEqual(logs.filter(line => line.includes('actual-model=')), ['[copilot] actual-model=MiniMax-M3']);
});

test('Copilot prompt/body/stderr model names and unknown JSON do not claim actual model', async t => {
  const { result, logs } = await run(t, 'plain gpt-5.4 output\n{"type":"unknown","data":{"model":"claude-sonnet"}}\n', 0,
    '{"type":"session.tools_updated","data":{"model":"not stdout"}}\n');
  assert.equal(result.ok, true); assert.equal(logs.some(line => line.includes('actual-model=')), false);
});

test('Copilot retains its exit-code contract for a recoverable session error followed by successful exit', async t => {
  const { result } = await run(t, '{"type":"session.error","data":{"errorType":"model_call","message":"retry warning"}}\n', 0);
  assert.equal(result.ok, true);
});
