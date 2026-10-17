import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { stringify } from 'yaml';
import type { AgentRunInput } from '../src/agentAdapter';
import { parseGoalConfiguration } from '../src/goal/configuration';
import { runGoal, type RunGoalOptions } from '../src/goal/runGoal';
import { readGoalNodeArtifact, readGoalNodeOutput } from '../src/observability/goalNodeOutput';
import type { NodeOutputEntry } from '../src/observability/nodeOutput';

function setup(t: TestContext, runId: string) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-goal-output-')), repoRoot = path.join(directory, 'repo'); fs.mkdirSync(repoRoot);
  fs.writeFileSync(path.join(repoRoot, 'file.txt'), 'original');
  t.after(() => { assert.equal(path.dirname(directory), os.tmpdir()); fs.rmSync(directory, { recursive: true, force: true }); });
  const configuration = parseGoalConfiguration({ repoRoot, planner: { agent: 'codex' }, agents: { worker: { agent: 'codex', model: 'fixture-model' } }, verifier: 'worker', allowedWritePaths: ['file.txt'] });
  return { directory, repoRoot, configuration, storeRoot: path.join(directory, 'state'), runId, goal: 'Write checked file' };
}
function workflow(retry = false) {
  return stringify({ name: 'output-test', version: '1', description: 'Task output capture', input: { type: 'object', properties: { goal: { type: 'string' } }, required: ['goal'], additionalProperties: false }, output: { type: 'object', properties: { result: { type: 'object' } }, required: ['result'], additionalProperties: false }, outputs: { result: { node: 'verify' } }, nodes: [
    { name: 'write', type: 'code', function: 'worker', ...(retry ? { retry: { attempts: 1, backoff_ms: [0] } } : {}), inputs: { task: { value: 'Write file and check output' }, writeScope: { value: ['file.txt'] }, readOnly: { value: false } } },
    { name: 'verify', type: 'code', function: 'goal-verify', depends_on: ['write'], inputs: { task: { value: 'Verify file' }, writeScope: { value: [] }, readOnly: { value: true } } },
  ] });
}
function task(input: AgentRunInput): string { return JSON.parse(fs.readFileSync(input.env!.NOMI_AGENT_SESSION_FILE!, 'utf8')).taskId; }
function report(input: AgentRunInput, verified = true) { fs.writeFileSync(path.join(input.repoRoot, '.nomi-task-result.json'), JSON.stringify({ summary: verified ? 'checked' : 'acceptance failed', verified, evidence: ['Read file contents'] })); }
const success = { ok: true, exitCode: 0, durationMs: 1, summary: 'done' };
async function all(options: Parameters<typeof readGoalNodeOutput>[0]): Promise<NodeOutputEntry[]> {
  const entries: NodeOutputEntry[] = []; let afterSequence = 0;
  for (;;) {
    const page = await readGoalNodeOutput({ ...options, afterSequence, limit: 1 });
    assert(page.output); assert.equal(page.output.complete, true);
    if (!page.output.entries.length) return entries;
    entries.push(...page.output.entries); assert(page.output.nextSequence > afterSequence); afterSequence = page.output.nextSequence;
  }
}

test('actual goal preserves long stdout/stderr exactly, separates retry attempts, and enforces task/ref ownership', async t => {
  const f = setup(t, 'raw-retry'), stdout = 'stdout\n雪🙂'.repeat(30000), stderr = 'stderr\r\nfailure detail'.repeat(20000);
  let calls = 0;
  await runGoal({ ...f, planner: { plan: async () => ({ yaml: workflow(true), rationale: 'Retry transient writer' }) }, adapterFor: agent => ({ id: agent, run: async input => {
    if (task(input) === 'write') {
      calls++; input.onOutput?.({ stream: 'stdout', text: calls === 1 ? 'first failed attempt' : stdout }); input.onOutput?.({ stream: 'stderr', text: stderr });
      if (calls === 1) return { ...success, ok: false, exitCode: 1 };
      fs.writeFileSync(path.join(input.repoRoot, 'file.txt'), 'delivered');
    } else report(input);
    return success;
  } }) });
  const view = await readGoalNodeOutput({ ...f, nodePath: 'write' }); assert.equal(view.attempts.length, 2); assert.deepEqual(view.attempts.map(attempt => attempt.attempt), [1, 2]);
  const first = await all({ ...f, nodePath: 'write', ref: view.attempts[0]!.ref }), second = await all({ ...f, nodePath: 'write', ref: view.attempts[1]!.ref });
  assert.equal(first.find(entry => entry.event.type === 'transport.stdout')!.event.text, 'first failed attempt');
  assert.equal(second.find(entry => entry.event.type === 'transport.stdout')!.event.text, stdout);
  assert.equal(second.find(entry => entry.event.type === 'transport.stderr')!.event.text, stderr);
  assert.notEqual(view.attempts[0]!.ref, view.attempts[1]!.ref);
  await assert.rejects(readGoalNodeOutput({ ...f, nodePath: 'verify', ref: view.attempts[0]!.ref }), /does not belong/);
  await assert.rejects(readGoalNodeOutput({ ...f, nodePath: 'missing' }), /Unknown goal node/);
  await assert.rejects(readGoalNodeOutput({ ...f, nodePath: 'write', ref: '../session.json' }), /does not belong/);
});

test('failed verified:false reports remain fully readable after goal execution fails', async t => {
  const f = setup(t, 'failed-report');
  await assert.rejects(runGoal({ ...f, planner: { plan: async () => ({ yaml: workflow(), rationale: 'Check acceptance' }) }, adapterFor: agent => ({ id: agent, run: async input => {
    if (task(input) === 'write') fs.writeFileSync(path.join(input.repoRoot, 'file.txt'), 'delivered'); else { input.onOutput?.({ stream: 'stderr', text: 'check failed\n' }); report(input, false); }
    return success;
  } }) }), /verification|failed/i);
  const entries = await all({ ...f, nodePath: 'verify' });
  assert.equal(JSON.parse(String(entries.find(entry => entry.event.type === 'task.report.raw')!.event.text)).verified, false);
  const parsed = entries.find(entry => entry.event.type === 'task.report')!.event.report as { verified: boolean }; assert.equal(parsed.verified, false);
  assert(entries.some(entry => entry.event.type === 'task.failed'));
  assert.equal(entries.find(entry => entry.event.type === 'transport.stderr')!.event.text, 'check failed\n');
});

test('not-started is explicit and artifacts reject changed content and linked task directories', async t => {
  const f = setup(t, 'artifacts'); let workspace = '';
  const options: RunGoalOptions = { ...f, planner: { plan: async () => ({ yaml: workflow(), rationale: 'Deliver output' }) }, adapterFor: agent => ({ id: agent, run: async input => {
    if (task(input) === 'write') { workspace = input.repoRoot; fs.writeFileSync(path.join(workspace, 'file.txt'), 'delivered'); } else report(input);
    return success;
  } }) };
  await runGoal({ ...options, planOnly: true });
  assert.equal((await readGoalNodeOutput({ ...f, nodePath: 'write' })).unavailable, 'not-started');
  await runGoal({ ...options, resume: true });
  const artifact = await readGoalNodeArtifact({ ...f, nodePath: 'write', artifactPath: 'file.txt' }); assert.equal(artifact.content, 'delivered');
  fs.writeFileSync(path.join(workspace, 'file.txt'), 'tampered!');
  await assert.rejects(readGoalNodeArtifact({ ...f, nodePath: 'write', artifactPath: 'file.txt' }), /changed/);
  fs.writeFileSync(path.join(workspace, 'file.txt'), 'delivered');
  const tasks = path.dirname(workspace), relocated = path.join(f.directory, 'relocated-tasks');
  fs.renameSync(tasks, relocated);
  fs.symlinkSync(relocated, tasks, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    await assert.rejects(readGoalNodeOutput({ ...f, nodePath: 'write' }), /link|directory/i);
    await assert.rejects(readGoalNodeArtifact({ ...f, nodePath: 'write', artifactPath: 'file.txt' }), /link|directory/i);
  } finally { fs.unlinkSync(tasks); fs.renameSync(relocated, tasks); }
});
