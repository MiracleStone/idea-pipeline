import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { stringify } from 'yaml';
import { FileWorkflowStore } from '@nomi-ai/workflow/node';
import { parseGoalConfiguration } from '../src/goal/configuration';
import { runGoal, type RunGoalOptions } from '../src/goal/runGoal';
import type { AgentRunInput } from '../src/agentAdapter';

function fixture(t: TestContext) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-goal-edge-'));
  const repoRoot = path.join(directory, 'repo'); fs.mkdirSync(repoRoot);
  for (const id of ['a', 'b', 'c']) fs.writeFileSync(path.join(repoRoot, `${id}.txt`), `old-${id}`);
  t.after(() => { assert.equal(path.dirname(directory), os.tmpdir()); fs.rmSync(directory, { recursive: true, force: true }); });
  const configuration = parseGoalConfiguration({ repoRoot, planner: { agent: 'codex' }, agents: { worker: { agent: 'codex', model: 'chosen', capacity: 1 } }, verifier: 'worker', maxConcurrency: 3, allowedWritePaths: ['a.txt', 'b.txt', 'c.txt'] });
  return { directory, repoRoot, configuration, storeRoot: path.join(directory, 'state') };
}
function workflow(profile = 'worker') {
  return stringify({ name: 'goal-edge', version: '1', description: 'Independent writes and final acceptance',
    input: { type: 'object', properties: { goal: { type: 'string' } }, required: ['goal'], additionalProperties: false },
    output: { type: 'object', properties: { result: { type: 'object' } }, required: ['result'], additionalProperties: false },
    outputs: { result: { node: 'verify' } }, nodes: [
      ...['a', 'b', 'c'].map(name => ({ name, type: 'code', function: profile, inputs: { task: { value: `Update ${name} and check contents` }, writeScope: { value: [`${name}.txt`] }, readOnly: { value: false } } })),
      { name: 'verify', type: 'code', function: 'goal-verify', depends_on: ['a', 'b', 'c'], inputs: { task: { value: 'Verify all files' }, writeScope: { value: [] }, readOnly: { value: true } } },
    ] });
}
function session(input: AgentRunInput): { taskId: string; endpoint: string; token: string } { return JSON.parse(fs.readFileSync(input.env!.NOMI_AGENT_SESSION_FILE!, 'utf8')); }
const success = { ok: true, exitCode: 0, durationMs: 1, summary: 'done' };

test('goal profile capacity limits active workers below global concurrency', async t => {
  const f = fixture(t); let active = 0, peak = 0, writes = 0;
  const options: RunGoalOptions = { ...f, goal: 'Update three independent files', runId: 'capacity', planner: { plan: async () => ({ yaml: workflow(), rationale: 'Disjoint scopes; provider capacity remains one.' }) },
    adapterFor: agent => ({ id: agent, run: async input => {
      const task = session(input).taskId;
      if (task === 'verify') {
        assert.equal(writes, 3); assert.equal(active, 0);
        for (const id of ['a', 'b', 'c']) assert.equal(fs.readFileSync(path.join(input.repoRoot, `${id}.txt`), 'utf8'), `new-${id}`);
        fs.writeFileSync(path.join(input.repoRoot, '.nomi-task-result.json'), JSON.stringify({ summary: 'All files checked', verified: true, evidence: ['Compared all three contents'] }));
      } else { active++; peak = Math.max(peak, active); await new Promise(resolve => setTimeout(resolve, 30)); fs.writeFileSync(path.join(input.repoRoot, `${task}.txt`), `new-${task}`); active--; writes++; }
      return success;
    } }) };
  const result = await runGoal(options); assert.equal(result.run!.status, 'succeeded'); assert.equal(peak, 1);
});

test('cancelled workers cannot apply snapshots, concurrent run owners are rejected, and all tasks reconcile terminal', async t => {
  const f = fixture(t); const controller = new AbortController();
  let started!: () => void, release!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; }), barrier = new Promise<void>(resolve => { release = resolve; });
  let calls = 0; let savedSession: ReturnType<typeof session> | undefined;
  const options: RunGoalOptions = { ...f, goal: 'Update files', runId: 'cancelled', signal: controller.signal,
    planner: { plan: async () => ({ yaml: workflow(), rationale: 'Write independent files' }) }, adapterFor: agent => ({ id: agent, run: async input => {
      calls++; savedSession = session(input); fs.writeFileSync(path.join(input.repoRoot, `${savedSession.taskId}.txt`), 'uncommitted snapshot'); started(); await barrier; return success;
    } }) };
  const running = runGoal(options);
  await ready;
  await assert.rejects(runGoal({ ...options, signal: undefined, planOnly: true, resume: true }), /locked/);
  controller.abort(new Error('Operator cancellation')); release();
  await assert.rejects(running, /cancel|failed/i);
  assert.equal(calls, 1);
  for (const id of ['a', 'b', 'c']) assert.equal(fs.readFileSync(path.join(f.repoRoot, `${id}.txt`), 'utf8'), `old-${id}`);
  const store = new FileWorkflowStore(f.storeRoot);
  const run = (await store.read('runs/cancelled'))!.value as { status: string };
  assert.equal(run.status, 'cancelled');
  const state = (await store.read('coordination/cancelled'))!.value as { tasks: Record<string, { state: string }> };
  assert(Object.values(state.tasks).every(task => task.state === 'cancelled'));
  assert(savedSession);
  const tasks = path.join(f.storeRoot, 'goal-runs', fs.readdirSync(path.join(f.storeRoot, 'goal-runs'))[0]!, 'tasks');
  assert(!fs.readdirSync(tasks).some(file => file.endsWith('.session.json')), 'ephemeral credentials removed');
});

test('missing review artifacts are restored from immutable entry without replanning; unknown profiles never dispatch', async t => {
  const f = fixture(t); let plans = 0, workers = 0;
  const options: RunGoalOptions = { ...f, goal: 'Plan file updates', runId: 'artifacts', planOnly: true,
    planner: { plan: async () => { plans++; return { yaml: workflow(), rationale: 'Independent scopes' }; } }, adapterFor: agent => ({ id: agent, run: async () => { workers++; return success; } }) };
  const result = await runGoal(options);
  fs.unlinkSync(result.yamlFile); fs.unlinkSync(result.rationaleFile);
  fs.unlinkSync(path.join(path.dirname(result.yamlFile), 'ownership.json'));
  const restored = await runGoal({ ...options, resume: true });
  assert.equal(fs.readFileSync(restored.yamlFile, 'utf8'), workflow()); assert.equal(fs.readFileSync(restored.rationaleFile, 'utf8'), 'Independent scopes');
  assert.equal(plans, 1); assert.equal(workers, 0);
  await assert.rejects(runGoal({ ...options, runId: 'unknown-profile', planOnly: false, planner: { plan: async () => ({ yaml: workflow('unconfigured'), rationale: 'Invalid profile' }) } }), /configured agent capabilities/);
  assert.equal(workers, 0);
});
