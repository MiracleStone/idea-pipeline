import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCoordinatedAgentCapability } from '../src/goal/agentCapability';
import type { CentralScheduler } from '../src/coordination/centralScheduler';
import type { AgentRunInput, AgentRunResult } from '../src/agentAdapter';

async function fixture(run: (input: AgentRunInput) => Promise<AgentRunResult>, readOnly = false, signal?: AbortSignal, requireVerification = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-goal-capability-'));
  const repo = path.join(root, 'repo'), sessions = path.join(root, 'sessions');
  fs.mkdirSync(repo); fs.writeFileSync(path.join(repo, 'source.txt'), 'before');
  const skill = path.join(root, 'SKILL.md'); fs.writeFileSync(skill, 'Use the coordinator inbox.');
  const states: string[] = [], events: unknown[] = [];
  const scheduler = {
    openSession: (taskId: string, attempt: number) => {
      assert.equal(states.at(-1), 'running');
      return { endpoint: 'http://127.0.0.1:1', token: 'fixture-secret', taskId, attempt };
    },
    setTaskState: (_task: string, state: string) => { states.push(state); },
  } as unknown as CentralScheduler;
  const capability = createCoordinatedAgentCapability({ id: 'worker', selection: { agent: 'mock', model: 'fixture-model' },
    repoRoot: repo, sessionRoot: sessions, timeoutMs: 1000, scheduler, skillFile: skill, clientFile: path.join(root, 'client.cjs'),
    adapterFor: () => ({ id: 'mock', run }), workspace: { includePaths: ['source.txt'] }, requireVerification });
  let succeeded = false;
  try {
    const output = await capability.execute({ task: 'Edit source', writeScope: ['source.txt'], readOnly, context: { upstream: 'ready' } },
      { runId: 'run', nodePath: 'worker', attempt: 2, operationId: 'operation', signal, emit: event => { events.push(event); } });
    succeeded = true;
    return output;
  } finally {
    try {
      assert.ok(states.includes('running'));
      const prompts = fs.readdirSync(sessions).filter(name => name.endsWith('.prompt.txt'));
      assert.equal(prompts.length, 1);
      assert.equal(fs.readFileSync(path.join(repo, 'source.txt'), 'utf8'), succeeded && !readOnly ? 'after' : 'before');
      assert.equal(fs.existsSync(path.join(repo, '.nomi-task-result.json')), false);
      assert.equal(fs.existsSync(path.join(repo, 'unexpected.txt')), false);
      assert.ok(!fs.readFileSync(path.join(sessions, prompts[0]!), 'utf8').includes('fixture-secret'));
      if (!fs.readdirSync(sessions).some(name => name.endsWith('.session.json'))) assert.ok(states.includes('completed') || states.includes('failed'));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
}

test('coordinated worker receives a private session, shared skill and isolated workspace', async () => {
  const output = await fixture(async input => {
    assert.equal(input.model, 'fixture-model'); assert.equal(input.attempt, 2); assert.equal(input.isolatedWorkspace, true);
    assert.equal(input.env!.NOMI_AGENT_COORDINATION, '1');
    const manifest = JSON.parse(fs.readFileSync(input.env!.NOMI_AGENT_SESSION_FILE!, 'utf8'));
    assert.equal(manifest.token, 'fixture-secret'); assert.equal(manifest.taskId, 'worker');
    assert.match(input.prompt, /Use the coordinator inbox/); assert.match(input.prompt, /upstream/);
    assert.equal(path.dirname(input.env!.NOMI_AGENT_SESSION_FILE!), path.dirname(input.repoRoot));
    fs.writeFileSync(path.join(input.repoRoot, 'source.txt'), 'after');
    input.log('working');
    return { ok: true, exitCode: 0, durationMs: 1, summary: 'done' };
  });
  assert.match((output as {outputRef:string}).outputRef, /^o-[a-f0-9]{16}\.jsonl$/);
  const { outputRef: _ref, ...result } = output as Record<string, unknown>;
  assert.deepEqual(result, { agent: 'mock', model: 'fixture-model', summary: 'done' });
});

test('read-only and unauthorized changes are rejected before delivery', async () => {
  await assert.rejects(fixture(async input => {
    fs.writeFileSync(path.join(input.repoRoot, 'source.txt'), 'after');
    return { ok: true, exitCode: 0, durationMs: 1, summary: 'done' };
  }, true), /Read-only/);
  await assert.rejects(fixture(async input => {
    fs.writeFileSync(path.join(input.repoRoot, 'unexpected.txt'), 'outside');
    return { ok: true, exitCode: 0, durationMs: 1, summary: 'done' };
  }), /outside write scope/);
});

test('nonzero exit and unresolved process cleanup fail even if adapter reports ok', async () => {
  await assert.rejects(fixture(async () => ({ ok: true, exitCode: 1, durationMs: 1, summary: 'bad exit' })), /bad exit/);
  await assert.rejects(fixture(async () => ({ ok: true, exitCode: 0, durationMs: 1, summary: 'still running', cleanupPending: true })), /still running/);
});

test('cancellation after adapter returns discards edits and fails the task', async () => {
  const controller = new AbortController();
  await assert.rejects(fixture(async input => {
    assert.equal(input.signal?.aborted, false);
    fs.writeFileSync(path.join(input.repoRoot, 'source.txt'), 'after');
    controller.abort(new Error('fixture cancellation'));
    return { ok: true, exitCode: 0, durationMs: 1, summary: 'done' };
  }, false, controller.signal), /fixture cancellation/);
});

test('verification requires a successful report and concrete evidence even after exit zero', async () => {
  const success: AgentRunResult = { ok: true, exitCode: 0, durationMs: 1, summary: 'CLI exited' };
  await assert.rejects(fixture(async () => success, true, undefined, true), /successful verification/);
  await assert.rejects(fixture(async input => {
    fs.writeFileSync(path.join(input.repoRoot, '.nomi-task-result.json'), JSON.stringify({ summary: 'failed', verified: false, evidence: ['test failed'] }));
    return success;
  }, true, undefined, true), /successful verification/);
  await assert.rejects(fixture(async input => {
    fs.writeFileSync(path.join(input.repoRoot, '.nomi-task-result.json'), JSON.stringify({ summary: 'missing checks', verified: true, evidence: [] }));
    return success;
  }, true, undefined, true), /successful verification/);
  const output = await fixture(async input => {
    fs.writeFileSync(path.join(input.repoRoot, '.nomi-task-result.json'), JSON.stringify({ summary: 'Acceptance checks passed', verified: true, evidence: ['Checked source.txt: before'] }));
    return success;
  }, true, undefined, true);
  assert.match((output as {outputRef:string}).outputRef, /^o-[a-f0-9]{16}\.jsonl$/);
  const { outputRef: _ref, ...result } = output as Record<string, unknown>;
  assert.deepEqual(result, { agent: 'mock', model: 'fixture-model', summary: 'Acceptance checks passed', verified: true, evidence: ['Checked source.txt: before'] });
});
