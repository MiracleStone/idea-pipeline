import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { isCodeAgentId, isPipelineAgentId, validateAgentSelection } from '../src/agentAdapter';
import { createCliAgentAdapter, parseCliAgentConfiguration } from '../src/adapters/cliAgent';
import { getLocalAgent } from '../src/adapters/local';
import { parseRemoteAgentRequest } from '../src/remote/protocol';
import { captureWorkspace } from '../src/remote/workspace';

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-cli-registry-test-'));
  t.after(() => { assert.equal(path.dirname(root), os.tmpdir()); fs.rmSync(root, { recursive: true, force: true }); });
  return root;
}

test('agent selections carry logical IDs and models, never executable definitions', () => {
  for (const agent of ['codex', 'claude-code', 'pi', 'my-company-agent']) {
    assert(isCodeAgentId(agent)); assert(isPipelineAgentId(agent));
    assert.deepEqual(validateAgentSelection({ agent, model: 'provider/model' }), { agent, model: 'provider/model' });
  }
  for (const agent of ['', '../agent', 'cmd /c', '__proto__', 'a'.repeat(65)]) assert.equal(isPipelineAgentId(agent), false);
  assert.equal(isCodeAgentId('mock'), false);
  assert.throws(() => validateAgentSelection({ agent: 'pi', command: 'arbitrary' }));
  assert.throws(() => validateAgentSelection({ agent: 'pi', model: '--extra-option' }));
});

test('execution host registers built-ins and operator-owned generic CLI profiles', () => {
  assert.equal(getLocalAgent('claude-code').id, 'claude-code');
  assert.equal(getLocalAgent('pi').id, 'pi');
  const profiles = parseCliAgentConfiguration({ 'custom-cli': { command: process.execPath, args: ['local-agent.js'], modelArgs: ['--model'] } });
  assert.equal(getLocalAgent('custom-cli', profiles).id, 'custom-cli');
  assert.throws(() => getLocalAgent('remote-only', {}), /not registered/);
  assert.throws(() => parseCliAgentConfiguration({ codex: { command: 'replacement' } }), /reserved/);
  assert.throws(() => parseCliAgentConfiguration({ custom: { command: 'node', shell: true } }), /Invalid CLI/);
  assert.throws(() => parseCliAgentConfiguration({ custom: { command: 'node', prompt: ['stdin'] } }), /prompt must/);
  assert.throws(() => parseCliAgentConfiguration({ '../custom': { command: 'node' } }));
});

test('generic stdin and argv transports preserve literal text and use the supplied workspace', async t => {
  const root = fixture(t), script = path.join(root, 'fake-agent.cjs');
  fs.writeFileSync(script, `let prompt='';process.stdin.setEncoding('utf8');process.stdin.on('data',c=>prompt+=c);process.stdin.on('end',()=>{require('fs').writeFileSync('captured.json',JSON.stringify({prompt,argv:process.argv.slice(2),cwd:process.cwd()}));console.log('offline progress 雪');});`);
  const prompt = 'line one\nline two $(not-a-command) "quoted"';
  for (const transport of ['stdin', 'argument'] as const) {
    const logs: string[] = [];
    const adapter = createCliAgentAdapter('custom-cli', { command: process.execPath, args: [script],
      prompt: transport, ...(transport === 'argument' ? { promptArgs: ['--prompt'] } : {}), modelArgs: ['--model'] });
    const result = await adapter.run({ repoRoot: root, prompt, model: 'provider/model', timeoutMs: 3000, attempt: 1, log: line => logs.push(line) });
    assert.equal(result.ok, true); assert.equal(result.usage, undefined);
    const captured = JSON.parse(fs.readFileSync(path.join(root, 'captured.json'), 'utf8'));
    assert.equal(captured.cwd, root);
    assert.deepEqual(captured.argv, ['--model', 'provider/model', ...(transport === 'argument' ? ['--prompt', prompt] : [])]);
    assert.equal(captured.prompt, transport === 'stdin' ? prompt : '');
    assert(logs.some(line => line.includes('offline progress 雪')));
  }
});

test('generic failed exits and pre-aborted signals cannot certify success', async t => {
  const root = fixture(t), adapter = createCliAgentAdapter('custom-cli', { command: process.execPath, args: ['-e', 'process.exit(7)'] });
  const input = { repoRoot: root, prompt: '', timeoutMs: 3000, attempt: 1, log: () => {} };
  const failed = await adapter.run(input);
  assert.equal(failed.ok, false); assert.equal(failed.exitCode, 7);
  const signal = AbortSignal.abort();
  const cancelled = await adapter.run({ ...input, signal });
  assert.equal(cancelled.ok, false); assert.match(cancelled.summary, /cancelled before spawn/);
});

test('remote request accepts registered logical IDs and rejects injected command or credentials', t => {
  const root = fixture(t), snapshot = captureWorkspace(root);
  const input = { type: 'start', protocol: 1, requestId: 'test', agent: 'remote-only-cli',
    model: 'provider/model', prompt: 'task', timeoutMs: 1000, attempt: 1, snapshot };
  assert.equal(parseRemoteAgentRequest(input).agent, 'remote-only-cli');
  assert.throws(() => parseRemoteAgentRequest({ ...input, agent: '/bin/bash' }), /agent ID/);
  assert.throws(() => parseRemoteAgentRequest({ ...input, model: '--extra-option' }), /model identifier/);
  assert.throws(() => parseRemoteAgentRequest({ ...input, command: 'bash' }), /unknown field/);
  assert.throws(() => parseRemoteAgentRequest({ ...input, env: { API_KEY: 'not forwarded' } }), /not allowed/);
});
