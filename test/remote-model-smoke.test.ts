import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import test, { type TestContext } from 'node:test';

import { runRemoteAgentStdio } from '../src/remote/stdio';
import { buildCodexArgs } from '../src/adapters/codex';
import type { AgentAdapter, AgentRunInput } from '../src/agentAdapter';

const requireCjs = createRequire(__filename);
const smoke = requireCjs('../bin/remote-model-smoke.cjs');
const digest = (bytes: string | Buffer) => crypto.createHash('sha256').update(bytes).digest('hex');

async function fixture(t: TestContext, variant: 'success' | 'wrong-nonce' | 'cleanup-pending' | 'wait-cancel' = 'success') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-model-smoke-test-'));
  const clientPath = requireCjs.resolve('@nomi/agent-link/client');
  const token = crypto.randomBytes(32).toString('base64url');
  const envelopes: { type: string; messageId: string; payload: Record<string, unknown> }[] = [];
  const artifacts: Buffer[] = [], messages = new Map<string, string>();
  let rejectUpload = false;
  const server = http.createServer(async (request, response) => {
    try {
      assert.equal(request.headers.authorization, `Bearer ${token}`);
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const bytes = Buffer.concat(chunks), url = new URL(request.url!, 'http://localhost');
      let value;
      if (request.method === 'POST' && url.pathname === '/messages') {
        const envelope = JSON.parse(bytes.toString('utf8'));
        const previous = messages.get(envelope.messageId);
        if (previous) assert.equal(previous, bytes.toString('utf8'));
        else { messages.set(envelope.messageId, bytes.toString('utf8')); envelopes.push(envelope); }
        value = { message: { ...envelope, from: 'test-peer', sequence: envelopes.length, at: 1 }, duplicate: Boolean(previous) };
      } else if (request.method === 'PUT' && url.pathname.startsWith('/artifacts/')) {
        assert.equal(url.pathname, `/artifacts/${digest(bytes)}`);
        if (rejectUpload) { rejectUpload = false; response.writeHead(500); response.end('{"error":"injected upload failure"}'); return; }
        artifacts.push(bytes);
        value = { name: url.searchParams.get('name'), size: bytes.length, sha256: digest(bytes) };
      } else throw new Error('Unexpected endpoint');
      response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify(value));
    } catch { response.writeHead(500); response.end('{"error":"fixture failure"}'); }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    assert.equal(path.dirname(root), os.tmpdir());
    fs.rmSync(root, { recursive: true, force: true });
  });
  const port = (server.address() as { port: number }).port;
  const requestFile = path.join(root, 'request.json'), config = path.join(root, 'peer.json'), cli = path.join(root, 'fake-cli.cjs');
  const task = { requestId: crypto.randomUUID(), nonce: crypto.randomBytes(16).toString('hex'),
    modelPrompt: 'Perform the authorized minimal model smoke and write its JSON result.', maxModelCalls: 1, timeoutMs: 90_000 };
  fs.writeFileSync(requestFile, JSON.stringify(task));
  fs.writeFileSync(config, JSON.stringify({ formatVersion: 1, url: `http://127.0.0.1:${port}`, token, peerId: 'test-peer', controllerId: 'controller' }), { mode: 0o600 });
  fs.writeFileSync(cli, `if(process.argv.includes('--version'))console.log('codex-cli 1.2.3');else if(process.argv.slice(2).join(' ')==='login status')console.error('Logged in using ChatGPT');else process.exit(99);`);
  const options = { runner: path.join(root, 'runner'), client: clientPath, config, requestFile, agent: 'codex',
    requestSha256: digest(fs.readFileSync(requestFile)), clientSha256: digest(fs.readFileSync(clientPath)) };
  let invocations = 0, activeInput: AgentRunInput | undefined;
  const adapter: AgentAdapter = { id: 'codex', async run(input) {
    invocations++; activeInput = input;
    assert.equal(input.env?.NOMI_IDEA_PIPELINE_SUBSCRIPTION_ONLY, '1');
    assert.equal(input.isolatedWorkspace, true);
    input.log('real helper / offline fake adapter progress');
    if (variant === 'wait-cancel') {
      await new Promise<void>(resolve => input.signal!.addEventListener('abort', () => resolve(), { once: true }));
      return { ok: false, exitCode: null, durationMs: 1, summary: 'fake cancellation observed' };
    }
    const source = JSON.parse(fs.readFileSync(path.join(input.repoRoot, 'smoke-input.json'), 'utf8'));
    fs.writeFileSync(path.join(input.repoRoot, 'remote-model-result.json'), JSON.stringify({ requestId: source.requestId,
      nonce: variant === 'wrong-nonce' ? 'wrong' : source.nonce, sum: 95, message: 'offline fake adapter response' }));
    return { ok: true, exitCode: 0, durationMs: 1, summary: 'fake completed', usage: { inputTokens: 11, outputTokens: 3 },
      ...(variant === 'cleanup-pending' ? { cleanupPending: true } : {}) };
  } };
  const dependencies = { pipeline: { buildCodexArgs, runRemoteAgentStdio: (settings: Parameters<typeof runRemoteAgentStdio>[0]) =>
    runRemoteAgentStdio({ ...settings, adapterFor: () => adapter, heartbeatMs: 10 }) },
  preflight: { command: process.execPath, prefixArgs: [cli], env: {} } };
  const ledgerPath = path.join(root, 'remote-model-smoke-state', digest(task.requestId), 'ledger.json');
  return { root, task, options, dependencies, envelopes, artifacts, token, ledgerPath, cli,
    invocations: () => invocations, activeInput: () => activeInput, rejectNextUpload: () => { rejectUpload = true; } };
}

test('one offline adapter invocation uses real stdio helper and HTTP progress/artifact delivery, and duplicate only replays', async t => {
  const f = await fixture(t);
  const outcome = await smoke.runRemoteModelSmoke(f.options, f.dependencies);
  assert.equal(outcome.ok, true); assert.equal(outcome.modelInvocations, 1); assert.equal(f.invocations(), 1);
  assert.deepEqual(outcome.usage, { inputTokens: 11, outputTokens: 3 });
  assert.equal(outcome.output.nonce, f.task.nonce); assert.equal(outcome.output.sum, 95);
  assert(f.envelopes.some(value => value.type === 'task.accepted'));
  assert(f.envelopes.some(value => value.type === 'task.progress' && String(value.payload.message).includes('offline fake adapter')));
  assert(f.envelopes.some(value => value.type === 'agent.result'));
  assert(f.envelopes.some(value => value.type === 'task.result'));
  assert.equal(f.artifacts.length, 1);
  assert.equal(f.artifacts[0]!.toString('utf8').includes(f.token), false);
  const evidence = JSON.parse(f.artifacts[0]!.toString('utf8'));
  assert.equal(evidence.frames.filter((value: { type: string }) => value.type === 'result').length, 1);
  assert.equal(JSON.parse(fs.readFileSync(f.ledgerPath, 'utf8')).state, 'complete');
  await smoke.runRemoteModelSmoke(f.options, f.dependencies);
  assert.equal(f.invocations(), 1); assert.equal(f.artifacts.length, 1);
});

test('API or unknown Codex authentication blocks before any adapter invocation', async t => {
  const f = await fixture(t);
  fs.writeFileSync(f.cli, `if(process.argv.includes('--version'))console.log('codex-cli 1.2.3');else console.error('Logged in using an API key');`);
  const outcome = await smoke.runRemoteModelSmoke(f.options, f.dependencies);
  assert.equal(outcome.ok, false); assert.equal(outcome.modelInvocations, 0); assert.equal(f.invocations(), 0);
  assert.equal(outcome.reason, 'codex-chatgpt-auth-required');
  assert(f.envelopes.some(value => value.type === 'agent.blocked'));
});

test('completed model invocation survives upload failure and retry only publishes immutable evidence', async t => {
  const f = await fixture(t);
  f.rejectNextUpload();
  await assert.rejects(smoke.runRemoteModelSmoke(f.options, f.dependencies), /500/);
  assert.equal(f.invocations(), 1); assert.equal(f.artifacts.length, 0);
  const ledger = JSON.parse(fs.readFileSync(f.ledgerPath, 'utf8'));
  assert.equal(ledger.state, 'complete'); assert.equal(ledger.modelInvocations, 1); assert.equal(ledger.artifact, undefined);
  const outcome = await smoke.runRemoteModelSmoke(f.options, f.dependencies);
  assert.equal(outcome.ok, true); assert.equal(f.invocations(), 1); assert.equal(f.artifacts.length, 1);
  assert.equal(outcome.artifact.sha256, ledger.evidenceSha256);
});

test('modified completed evidence and different paired identity cannot publish or invoke again', async t => {
  const f = await fixture(t);
  f.rejectNextUpload();
  await assert.rejects(smoke.runRemoteModelSmoke(f.options, f.dependencies), /500/);
  const ledger = JSON.parse(fs.readFileSync(f.ledgerPath, 'utf8'));
  fs.writeFileSync(ledger.evidencePath, JSON.stringify({ requestId: f.task.requestId, ok: true, nonce: f.task.nonce }));
  const outcome = await smoke.runRemoteModelSmoke(f.options, f.dependencies);
  assert.equal(outcome.ok, false); assert.equal(outcome.reason, 'completed-evidence-invalid-not-retried');
  assert.equal(f.invocations(), 1); assert.equal(f.artifacts.length, 0);
  const config = JSON.parse(fs.readFileSync(f.options.config, 'utf8'));
  fs.writeFileSync(f.options.config, JSON.stringify({ ...config, peerId: 'different-peer' }));
  await assert.rejects(smoke.runRemoteModelSmoke(f.options, f.dependencies), /request-id-already-bound/);
  assert.equal(f.invocations(), 1);
});

test('API environment and old installed runtime subscription guard are refused without inference', async t => {
  const f = await fixture(t);
  assert.throws(() => smoke.preflight('codex', undefined, { ...f.dependencies.preflight, env: { CODEX_API_KEY: 'fake-key' } }), /api-auth-environment/);
  const old = { ...f.dependencies, pipeline: { runRemoteAgentStdio: f.dependencies.pipeline.runRemoteAgentStdio } };
  const outcome = await smoke.runRemoteModelSmoke(f.options, old);
  assert.equal(outcome.modelInvocations, 0); assert.equal(outcome.reason, 'pipeline-subscription-guard-unavailable');
  assert.equal(f.invocations(), 0);
});

test('wrong nonce and unconfirmed process cleanup fail after one adapter invocation', async t => {
  for (const variant of ['wrong-nonce', 'cleanup-pending'] as const) {
    const f = await fixture(t, variant);
    const outcome = await smoke.runRemoteModelSmoke(f.options, f.dependencies);
    assert.equal(outcome.ok, false); assert.equal(outcome.modelInvocations, 1); assert.equal(f.invocations(), 1);
    if (variant === 'cleanup-pending') assert.equal(outcome.cleanupPending, true);
    await smoke.runRemoteModelSmoke(f.options, f.dependencies); assert.equal(f.invocations(), 1);
  }
});

test('unknown invocation ledger and request identity mutation are never retried', async t => {
  const f = await fixture(t);
  await smoke.runRemoteModelSmoke(f.options, f.dependencies);
  const ledger = JSON.parse(fs.readFileSync(f.ledgerPath, 'utf8'));
  fs.writeFileSync(f.ledgerPath, JSON.stringify({ ...ledger, state: 'invocation-started' }));
  const outcome = await smoke.runRemoteModelSmoke(f.options, f.dependencies);
  assert.equal(outcome.modelInvocations, 1); assert.equal(outcome.ok, false); assert.equal(f.invocations(), 1);
  fs.writeFileSync(f.options.requestFile, JSON.stringify({ ...f.task, nonce: crypto.randomBytes(16).toString('hex') }));
  await assert.rejects(smoke.runRemoteModelSmoke({ ...f.options, requestSha256: digest(fs.readFileSync(f.options.requestFile)) }, f.dependencies), /request-id-already-bound/);
  assert.equal(f.invocations(), 1);
});

test('concurrent invocation loses atomic claim and outer cancellation is passed to real helper', async t => {
  const f = await fixture(t, 'wait-cancel');
  const first = smoke.runRemoteModelSmoke(f.options, { ...f.dependencies, outerTimeoutMs: 200 });
  while (!f.activeInput()) await new Promise(resolve => setTimeout(resolve, 5));
  const second = await smoke.runRemoteModelSmoke(f.options, f.dependencies);
  assert.equal(second.ok, false); assert.equal(second.modelInvocations, 1);
  const outcome = await first;
  assert.equal(outcome.ok, false); assert.equal(f.invocations(), 1); assert(f.activeInput()!.signal!.aborted);
});

test('task and downloaded source integrity are checked before loading a backend', async t => {
  const f = await fixture(t);
  assert.throws(() => smoke.validateTask({ ...f.task, maxModelCalls: 2 }), /invalid-single/);
  assert.throws(() => smoke.validateTask({ ...f.task, timeoutMs: 0 }), /invalid-single/);
  assert.throws(() => smoke.validateTask({ ...f.task, shellCommand: 'never execute' }), /invalid-single/);
  await assert.rejects(smoke.runRemoteModelSmoke({ ...f.options, clientSha256: '0'.repeat(64) }, f.dependencies), /artifact-sha256-mismatch/);
  await assert.rejects(smoke.runRemoteModelSmoke({ ...f.options, requestSha256: '0'.repeat(64) }, f.dependencies), /artifact-sha256-mismatch/);
  assert.equal(f.invocations(), 0); assert.equal(f.envelopes.length, 0);
});

test('non-Codex backends require explicit local subscription category', () => {
  assert.throws(() => smoke.preflight('copilot', undefined, { command: process.execPath, prefixArgs: ['-e', "console.log('1.2.3')", '--'], env: {} }), /explicit-local-subscription/);
});

test('custom CLI preflight never executes a guessed --version or launch prefix', async t => {
  const f = await fixture(t), marker = path.join(f.root, 'preflight-must-not-run');
  fs.writeFileSync(f.cli, `require('fs').writeFileSync(${JSON.stringify(marker)},'unexpected invocation');`);
  assert.deepEqual(smoke.preflight('custom-cli', 'subscription', f.dependencies.preflight),
    { authCategory: 'subscription', authSource: 'explicit-local-category' });
  assert.equal(fs.existsSync(marker), false);
  assert.throws(() => smoke.preflight('custom-cli', undefined, f.dependencies.preflight), /explicit-local-subscription/);
  assert.equal(fs.existsSync(marker), false);
});

test('custom CLI reserves exactly one adapter execution without a probe and reports only declared authentication', async t => {
  for (const authCategory of ['subscription', undefined]) {
    const f = await fixture(t), marker = path.join(f.root, 'preflight-must-not-run');
    fs.writeFileSync(f.cli, `require('fs').writeFileSync(${JSON.stringify(marker)},'unexpected probe');`);
    fs.writeFileSync(f.options.requestFile, JSON.stringify({ ...f.task, agent: 'custom-cli' }));
    let calls = 0;
    const adapter: AgentAdapter = { id: 'custom-cli', async run(input) {
      calls++;
      assert.equal(JSON.parse(fs.readFileSync(f.ledgerPath, 'utf8')).state, 'invocation-started');
      const source = JSON.parse(fs.readFileSync(path.join(input.repoRoot, 'smoke-input.json'), 'utf8'));
      fs.writeFileSync(path.join(input.repoRoot, 'remote-model-result.json'), JSON.stringify({ ...source, sum: 95 }));
      return { ok: true, exitCode: 0, durationMs: 1, summary: 'offline custom CLI fixture' };
    } };
    const dependencies = { ...f.dependencies, pipeline: { runRemoteAgentStdio: (settings: Parameters<typeof runRemoteAgentStdio>[0]) =>
      runRemoteAgentStdio({ ...settings, adapterFor: () => adapter }) } };
    const options = { ...f.options, agent: undefined, authCategory, requestSha256: digest(fs.readFileSync(f.options.requestFile)) };
    const result = await smoke.runRemoteModelSmoke(options, dependencies);
    assert.equal(fs.existsSync(marker), false);
    assert.equal(calls, authCategory ? 1 : 0);
    assert.equal(result.modelInvocations, authCategory ? 1 : 0);
    if (authCategory) {
      assert.equal(result.ok, true);
      assert.equal(result.authSource, 'explicit-local-category');
      assert.equal('backendVersion' in result, false);
      const accepted = f.envelopes.find(value => value.type === 'task.accepted')!.payload;
      assert.equal(accepted.authSource, 'explicit-local-category');
      assert.equal('version' in accepted, false);
      const evidence = JSON.parse(f.artifacts[0]!.toString('utf8'));
      assert.equal(evidence.authSource, 'explicit-local-category');
      assert.equal('backendVersion' in evidence, false);
    } else assert.equal(result.reason, 'explicit-local-subscription-category-required');
    await smoke.runRemoteModelSmoke(options, dependencies);
    assert.equal(calls, authCategory ? 1 : 0);
  }
});

test('workflow request chooses its agent and model and rejects a conflicting CLI selection', async t => {
  const f = await fixture(t);
  fs.writeFileSync(f.options.requestFile, JSON.stringify({ ...f.task, agent: 'claude-code', model: 'sonnet' }));
  const requestSha256 = digest(fs.readFileSync(f.options.requestFile));
  await assert.rejects(smoke.runRemoteModelSmoke({ ...f.options, requestSha256 }, f.dependencies), /workflow-agent-selection-conflict/);
  let calls = 0;
  const adapter: AgentAdapter = { id: 'claude-code', async run(input) {
    calls++;
    assert.equal(input.model, 'sonnet'); assert.equal(input.env, undefined);
    const source = JSON.parse(fs.readFileSync(path.join(input.repoRoot, 'smoke-input.json'), 'utf8'));
    fs.writeFileSync(path.join(input.repoRoot, 'remote-model-result.json'), JSON.stringify({ ...source, sum: 95 }));
    return { ok: true, exitCode: 0, durationMs: 1, summary: 'offline Claude fixture' };
  } };
  const dependencies = { ...f.dependencies, pipeline: { runRemoteAgentStdio: (settings: Parameters<typeof runRemoteAgentStdio>[0]) =>
    runRemoteAgentStdio({ ...settings, adapterFor: () => adapter }) } };
  const result = await smoke.runRemoteModelSmoke({ ...f.options, agent: undefined, requestSha256, authCategory: 'subscription' }, dependencies);
  assert.equal(result.ok, true); assert.equal(calls, 1);
  assert.equal(f.envelopes.find(value => value.type === 'task.accepted')?.payload.agent, 'claude-code');
  assert.equal(f.envelopes.find(value => value.type === 'task.accepted')?.payload.model, 'sonnet');
});
