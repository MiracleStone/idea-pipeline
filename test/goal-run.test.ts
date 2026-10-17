import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { stringify } from 'yaml';
import { parseWorkflowDefinition } from '@nomi-ai/workflow';
import { FileWorkflowStore } from '@nomi-ai/workflow/node';
import type { AgentAdapter, AgentRunInput } from '../src/agentAdapter';
import { parseGoalConfiguration } from '../src/goal/configuration';
import { runGoal, type RunGoalOptions } from '../src/goal/runGoal';
import { validateGoalWorkflow } from '../src/goal/validateGoalWorkflow';

function fixture(t: TestContext) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-goal-test-'));
  const repoRoot = path.join(directory, 'repo'); fs.mkdirSync(repoRoot);
  fs.writeFileSync(path.join(repoRoot, 'a.txt'), 'old-a'); fs.writeFileSync(path.join(repoRoot, 'b.txt'), 'old-b');
  t.after(() => { assert.equal(path.dirname(directory), os.tmpdir()); fs.rmSync(directory, { recursive: true, force: true }); });
  const configuration = parseGoalConfiguration({ repoRoot, planner: { agent: 'codex', model: 'planner-model' },
    agents: { fast: { agent: 'codex', model: 'fast-model' }, deep: { agent: 'codex', model: 'deep-model' }, reviewer: { agent: 'claude-code', model: 'review-model' } },
    verifier: 'reviewer', maxConcurrency: 3, allowedWritePaths: ['a.txt', 'b.txt', 'c.txt'] });
  return { directory, repoRoot, configuration, storeRoot: path.join(directory, 'state') };
}
function yaml(options: {overlap?: boolean; retry?: boolean; third?: boolean} = {}) {
  const nodes: object[] = [
    { name: 'a', type: 'code', function: 'fast', ...(options.retry ? { retry: { attempts: 1 } } : {}), inputs: { task: { value: 'Implement A; verify its output' }, writeScope: { value: ['a.txt'] }, readOnly: { value: false } } },
    { name: 'b', type: 'code', function: 'deep', inputs: { task: { value: 'Implement B; verify its output' }, writeScope: { value: [options.overlap ? 'a.txt' : 'b.txt'] }, readOnly: { value: false } } },
  ];
  if (options.third) nodes.push({ name: 'c', type: 'code', function: 'reviewer', inputs: { task: { value: 'Implement C' }, writeScope: { value: ['c.txt'] }, readOnly: { value: false } } });
  nodes.push({ name: 'verify', type: 'code', function: 'goal-verify', depends_on: options.third ? ['a', 'b', 'c'] : ['a', 'b'],
    inputs: { task: { value: 'Check all goal outputs and run acceptance checks' }, writeScope: { value: [] }, readOnly: { value: true }, context: { node: 'a' } } });
  return stringify({ name: 'autonomous-test', version: '1', description: 'Parallel outputs followed by verification',
    input: { type: 'object', properties: { goal: { type: 'string' } }, required: ['goal'], additionalProperties: false },
    output: { type: 'object', properties: { result: { type: 'object' } }, required: ['result'], additionalProperties: false },
    outputs: { result: { node: 'verify' } }, nodes });
}
function id(input: AgentRunInput): string {
  const session = JSON.parse(fs.readFileSync(input.env!.NOMI_AGENT_SESSION_FILE!, 'utf8'));
  return session.taskId;
}
function report(input: AgentRunInput) {
  assert.equal(fs.readFileSync(path.join(input.repoRoot, 'a.txt'), 'utf8'), 'new-a');
  assert.equal(fs.readFileSync(path.join(input.repoRoot, 'b.txt'), 'utf8'), 'new-b');
  fs.writeFileSync(path.join(input.repoRoot, '.nomi-task-result.json'), JSON.stringify({ summary: 'Acceptance checks passed', verified: true, evidence: ['Read and compared a.txt and b.txt with expected contents'] }));
}
const success = { ok: true, exitCode: 0, durationMs: 1, summary: 'completed' };

test('a goal creates a locked workflow then concurrently runs multiple providers/models with persistent messages and final verification', async t => {
  const fixtureData = fixture(t); const { repoRoot, configuration, storeRoot } = fixtureData;
  let planners = 0, calls = 0, active = 0, peak = 0, release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const selections: string[] = [];
  let yamlFile = '';
  const options: RunGoalOptions = { goal: 'Create three tested outputs', configuration, storeRoot, runId: 'parallel',
    planner: { plan: async request => {
      planners++; assert.equal(calls, 0); assert.equal(request.capabilities.length, 4);
      assert(request.constraints.some(item => item.includes('parallel')));
      assert(request.capabilities.some(capability => capability.description.includes('deep-model')));
      return { yaml: yaml({third:true}), rationale: 'A, B and C write disjoint files and can run concurrently. Verification waits for all.' };
    } },
    adapterFor: agent => ({ id: agent, run: async input => {
      calls++; const task = id(input); selections.push(`${agent}:${input.model}:${task}`);
      const files = fs.readdirSync(path.join(storeRoot, 'goal-runs'));
      yamlFile = path.join(storeRoot, 'goal-runs', files[0]!, 'workflow.yaml');
      assert(fs.existsSync(yamlFile), 'workflow is reviewable before any worker starts');
      assert.notEqual(input.repoRoot, repoRoot); assert.match(input.prompt, /Overall authorized goal: Create three tested outputs/);
      if (task === 'verify') { assert.equal(active, 0); report(input); return success; }
      active++; peak = Math.max(peak, active); if (active === 3) release();
      await Promise.race([barrier, new Promise<never>((_, reject) => { const timer = setTimeout(() => reject(new Error('Parallel barrier timed out')), 5000); timer.unref(); })]);
      const session = JSON.parse(fs.readFileSync(input.env!.NOMI_AGENT_SESSION_FILE!, 'utf8'));
      const call = async (endpoint: string, body: object) => {
        const response = await fetch(`${session.endpoint}/v1/${endpoint}`, { method: 'POST', headers: { Authorization: `Bearer ${session.token}` }, body: JSON.stringify(body) });
        assert.equal(response.status, 200); return response.json();
      };
      if (task === 'a') await call('send', { to: 'b', body: 'A interface ready', idempotencyKey: 'a-ready' });
      if (task === 'b') {
        let inbox: { messages: {body:string}[] } = {messages:[]};
        for (let attempt = 0; attempt < 30 && !inbox.messages.length; attempt++) {
          inbox = await call('inbox', {after:0}) as typeof inbox;
          if (!inbox.messages.length) await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.equal(inbox.messages[0]?.body, 'A interface ready');
        await call('send', {to:'a',body:'B received interface',idempotencyKey:'b-reply'});
      }
      fs.writeFileSync(path.join(input.repoRoot, `${task}.txt`), `new-${task}`); active--; return success;
    } } as AgentAdapter) };
  const result = await runGoal(options);
  assert.equal(result.run!.status, 'succeeded'); assert.equal(peak, 3);
  assert.deepEqual(selections.sort(), ['codex:fast-model:a', 'codex:deep-model:b', 'claude-code:review-model:c', 'claude-code:review-model:verify'].sort());
  assert.equal(fs.readFileSync(path.join(repoRoot, 'a.txt'), 'utf8'), 'new-a');
  assert.equal((result.run!.output!.result as {verified:boolean}).verified, true);
  assert.equal(fs.readFileSync(yamlFile, 'utf8'), yaml({third:true}));
  await runGoal({ ...options, resume: true }); assert.equal(planners, 1); assert.equal(calls, 4, 'completed tasks are reused');
  fs.writeFileSync(path.join(repoRoot, 'a.txt'), 'user-edited');
  await assert.rejects(runGoal({ ...options, resume: true }), /Repository content changed/);
  assert.equal(fs.readFileSync(path.join(repoRoot, 'a.txt'), 'utf8'), 'user-edited');
});

test('scope conflicts are repaired before execution; plan-only resumes without planning again and rejects changed artifacts/config', async t => {
  const { configuration, storeRoot } = fixture(t); let attempts = 0, calls = 0;
  const options: RunGoalOptions = { goal: 'Create A and B', configuration, storeRoot, runId: 'repair', planOnly: true,
    planner: {plan: async request => {
      attempts++; if (attempts > 1) assert.match(request.diagnostics.join(), /overlapping writeScope/);
      return { yaml: yaml({overlap: attempts === 1}), rationale: 'Use disjoint scopes' };
    }},
    adapterFor: agent => ({id:agent,run:async input => {
      calls++; const task = id(input); if (task === 'verify') report(input);
      else fs.writeFileSync(path.join(input.repoRoot, `${task}.txt`), `new-${task}`); return success;
    }}) };
  const planned = await runGoal(options); assert.equal(attempts, 2); assert.equal(calls, 0);
  const run = await runGoal({...options,planOnly:false,resume:true}); assert.equal(run.run!.status,'succeeded'); assert.equal(attempts,2);
  await assert.rejects(runGoal({...options,resume:true,goal:'Changed'}), /Goal or operator configuration changed/);
  fs.writeFileSync(planned.yamlFile, 'tampered');
  await assert.rejects(runGoal({...options,resume:true}), /review artifact changed/);
});

test('a failed task retries with a new coordination session and explicit verification failures are persisted and resumable', async t => {
  const { configuration, storeRoot } = fixture(t); let aCalls = 0, verifyCalls = 0;
  const options: RunGoalOptions = { goal:'Create A and B', configuration, storeRoot, runId:'retry',
    planner:{plan:async()=>({yaml:yaml({retry:true}),rationale:'Retry transient failure'})},
    adapterFor:agent=>({id:agent,run:async input=>{
      const task=id(input);
      if(task==='a' && ++aCalls===1) return {...success,ok:false,exitCode:1,summary:'transient'};
      if(task==='verify') { verifyCalls++; if(verifyCalls>1) report(input); }
      else fs.writeFileSync(path.join(input.repoRoot,`${task}.txt`),`new-${task}`);
      return success;
    }}) };
  await assert.rejects(runGoal(options), /verification|failed/i);
  assert.equal(aCalls,2); assert.equal(verifyCalls,1);
  const store=new FileWorkflowStore(storeRoot);
  const state=(await store.read('coordination/retry'))!.value as {tasks:Record<string,{state:string}>};
  assert.equal(state.tasks.verify!.state,'failed');
  const resumed=await runGoal({...options,resume:true}); assert.equal(resumed.run!.status,'succeeded'); assert.equal(aCalls,2); assert.equal(verifyCalls,2);
});

test('goal validator requires a final unconditional verifier and honors configured grants', t => {
  const { configuration }=fixture(t);
  const definition=parseWorkflowDefinition(yaml()); validateGoalWorkflow(definition,configuration);
  const invalid=structuredClone(definition); invalid.nodes[2]!.depends_on=['a'];
  assert.throws(()=>validateGoalWorkflow(invalid,configuration),/depend on every task/);
  const forbidden=structuredClone(definition); forbidden.nodes[0]!.inputs!.writeScope={value:['secrets.txt']};
  assert.throws(()=>validateGoalWorkflow(forbidden,configuration),/operator grants/);
  const conditional=structuredClone(definition); conditional.nodes[0]!.when={binding:{value:true},equals:true};
  assert.throws(()=>validateGoalWorkflow(conditional,configuration),/unconditional/);
});
