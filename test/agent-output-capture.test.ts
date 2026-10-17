import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import childProcess from 'node:child_process';
import { captureAgentOutput } from '../src/adapters/outputCapture';
import { createCliAgentAdapter } from '../src/adapters/cliAgent';
import type { AgentOutputChunk } from '../src/agentAdapter';
import { codexAdapter } from '../src/adapters/codex';
import { claudeCodeAdapter } from '../src/adapters/claudeCode';
import { piAdapter } from '../src/adapters/pi';
import { copilotAdapter } from '../src/adapters/copilot';
import { opencodeAdapter } from '../src/adapters/opencode';

const nativeSpawn = childProcess.spawn;

test('raw stream capture preserves large text, whitespace, unicode and arrival order', async () => {
  const stdout = new PassThrough(), stderr = new PassThrough();
  const chunks: AgentOutputChunk[] = [];
  const capture = captureAgentOutput({ stdout, stderr }, chunk => chunks.push(chunk));
  const large = '  multiline\r\n' + 'x'.repeat(200_000) + '\n';
  stdout.write(Buffer.from(large));
  stderr.write(Buffer.from('stderr first\n'));
  const unicode = Buffer.from('雪🙂');
  stdout.write(unicode.subarray(0, 1)); stdout.write(unicode.subarray(1, 4)); stdout.write(unicode.subarray(4));
  stderr.write(Buffer.from(' stderr last\r\n'));
  stdout.end(); stderr.end();
  await Promise.all([new Promise<void>(resolve => stdout.once('end', resolve)), new Promise<void>(resolve => stderr.once('end', resolve))]);
  assert.equal(capture.error, undefined);
  assert.equal(chunks.filter(chunk => chunk.stream === 'stdout').map(chunk => chunk.text).join(''), large + '雪🙂');
  assert.equal(chunks.filter(chunk => chunk.stream === 'stderr').map(chunk => chunk.text).join(''), 'stderr first\n stderr last\r\n');
  assert.equal(chunks[0]!.text, large); assert.equal(chunks[1]!.stream, 'stderr');
  assert.equal(chunks.at(-1)!.text, ' stderr last\r\n');
});

test('capture sink errors are contained and retained instead of escaping stream listeners', () => {
  const stdout = new PassThrough(), stderr = new PassThrough();
  let calls = 0;
  const failure = new Error('disk full');
  const capture = captureAgentOutput({ stdout, stderr }, () => { calls++; throw failure; });
  assert.doesNotThrow(() => stdout.write(Buffer.from('first')));
  assert.doesNotThrow(() => stderr.write(Buffer.from('later')));
  assert.equal(capture.error?.cause, failure); assert.equal(calls, 1);
  stdout.end(); stderr.end();
});

test('generic adapter exposes complete process output and fails when output persistence throws', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-agent-output-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const expected = 'Unicode 雪🙂\n' + 'z'.repeat(100_000) + '\n';
  const adapter = createCliAgentAdapter('fixture', { command: process.execPath,
    args: ['-e', "process.stdin.resume();process.stdin.on('end',()=>{process.stdout.write('Unicode 雪🙂\\n'+'z'.repeat(100000)+'\\n');process.stderr.write('diagnostic\\n');});"] });
  const input = { repoRoot: root, prompt: 'test', timeoutMs: 5000, attempt: 1, log: () => {} };
  const chunks: AgentOutputChunk[] = [];
  const success = await adapter.run({ ...input, onOutput: chunk => chunks.push(chunk) });
  assert.equal(success.ok, true);
  assert.equal(chunks.filter(chunk => chunk.stream === 'stdout').map(chunk => chunk.text).join(''), expected);
  assert.equal(chunks.filter(chunk => chunk.stream === 'stderr').map(chunk => chunk.text).join(''), 'diagnostic\n');
  const failed = await adapter.run({ ...input, onOutput: () => { throw new Error('disk full'); } });
  assert.equal(failed.ok, false); assert.match(failed.summary, /output capture failed/);
});

for (const adapter of [codexAdapter, claudeCodeAdapter, piAdapter, copilotAdapter, opencodeAdapter]) {
  test(`${adapter.id} captures raw terminal events and rejects output sink failure`, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-builtin-output-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.writeFileSync(path.join(root, `${adapter.id === 'claude-code' ? 'claude' : adapter.id}.exe`), 'fixture');
    const events = adapter.id === 'codex' ? [{ type: 'turn.completed' }]
      : adapter.id === 'claude-code' ? [{ type: 'result', subtype: 'success', is_error: false }]
        : adapter.id === 'pi' ? [{ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } }, { type: 'agent_end' }]
          : adapter.id === 'opencode' ? [{ type: 'step_finish', part: { reason: 'stop' } }] : [];
    const raw = adapter.id === 'copilot' ? '  complete output 雪🙂\r\n' : events.map(event => JSON.stringify(event)).join('\n') + '\n';
    t.mock.method(childProcess, 'spawn', (_command: string, args: readonly string[], options: childProcess.SpawnOptions) => {
      if (adapter.id === 'copilot') {
        assert.ok(args.includes('--no-ask-user'));
        assert.equal(args[args.indexOf('--output-format') + 1], 'json');
        assert.equal(args[args.indexOf('--stream') + 1], 'on');
      }
      return nativeSpawn(process.execPath, ['-e', `process.stdout.write(${JSON.stringify(raw)});`], { ...options, shell: false });
    });
    const input = { repoRoot: root, prompt: 'fixture', timeoutMs: 5000, attempt: 1, log: () => {}, env: { PATH: root } };
    const chunks: AgentOutputChunk[] = [];
    const success = await adapter.run({ ...input, onOutput: chunk => chunks.push(chunk) });
    assert.equal(success.ok, true, success.summary);
    assert.equal(chunks.filter(chunk => chunk.stream === 'stdout').map(chunk => chunk.text).join(''), raw);
    const failed = await adapter.run({ ...input, onOutput: () => { throw new Error('disk full'); } });
    assert.equal(failed.ok, false); assert.match(failed.summary, /output capture failed/);
  });
}
