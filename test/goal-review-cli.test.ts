import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { parse, stringify } from 'yaml';

test('packaged goal CLI waits for explicit approval, executes registered workers and invokes configured retrospective planner', { timeout: 30000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-goal-review-cli-'));
  const repoRoot = path.join(directory, 'repo'), storeRoot = path.join(directory, 'store');
  fs.mkdirSync(repoRoot); fs.writeFileSync(path.join(repoRoot, 'a.txt'), 'baseline');
  const goal = 'Write one verified artifact through the reusable CLI workflow';
  const yaml = stringify({ name: 'cli-review-fixture', version: '1', description: 'Writer followed by explicit acceptance',
    input: { type: 'object', properties: { goal: { type: 'string' } }, required: ['goal'], additionalProperties: false },
    output: { type: 'object', properties: { result: { type: 'object' } }, required: ['result'], additionalProperties: false }, outputs: { result: { node: 'check' } },
    nodes: [
      { name: 'a', type: 'code', function: 'worker', inputs: { task: { value: 'Write the artifact' }, writeScope: { value: ['a.txt'] }, readOnly: { value: false } } },
      { name: 'check', type: 'code', function: 'goal-verify', depends_on: ['a'], inputs: { task: { value: 'Read and verify the artifact' }, writeScope: { value: [] }, readOnly: { value: true } } },
    ] });
  const sourceFile = path.join(directory, 'source.yaml'), configFile = path.join(directory, 'config.json'), goalFile = path.join(directory, 'goal.txt');
  const counterFile = path.join(directory, 'calls.jsonl'), reviewRequestFile = path.join(directory, 'review-request.json'), script = path.join(directory, 'fixture-agent.cjs');
  fs.writeFileSync(sourceFile, yaml); fs.writeFileSync(goalFile, goal);
  const agent = 'cli-goal-review-fixture';
  fs.writeFileSync(configFile, JSON.stringify({ repoRoot, planner: { agent }, agents: { worker: { agent } }, verifier: 'worker', allowedWritePaths: ['a.txt'], timeoutMs: 5000, planningTimeoutMs: 5000 }));
  fs.writeFileSync(script, `
const fs=require('node:fs'),assert=require('node:assert/strict'),yaml=require(${JSON.stringify(require.resolve('yaml'))});
let prompt='';process.stdin.setEncoding('utf8');process.stdin.on('data',chunk=>prompt+=chunk);process.stdin.on('end',()=>{
 const counter=${JSON.stringify(counterFile)};
 const record=value=>fs.appendFileSync(counter,JSON.stringify(value)+'\\n');
 if(fs.existsSync('request.json')){
  const request=JSON.parse(fs.readFileSync('request.json','utf8'));
  assert.match(request.task,/Review and optimize/);assert.equal(request.input.authorizedGoal,${JSON.stringify(goal)});
  assert.equal(request.input.review.status,'succeeded');assert(request.input.review.evidence.some(line=>line.includes('Final verifier check: completed')));
  const prior=fs.readFileSync(counter,'utf8').trim().split('\\n').map(line=>JSON.parse(line));assert.deepEqual(prior.map(item=>item.task),['a','check']);
  fs.writeFileSync(${JSON.stringify(reviewRequestFile)},JSON.stringify(request,null,2));record({phase:'review',task:request.task});
  const definition=yaml.parse(request.previousYaml);definition.description='Writer followed by explicit acceptance, reviewed against terminal evidence';
  fs.writeFileSync('proposal.json',JSON.stringify({yaml:yaml.stringify(definition),rationale:'Observed writer and verifier both completed. Clarify the workflow description while preserving all task contracts, the required verifier dependency and scope.'}));
 }else{
  const session=JSON.parse(fs.readFileSync(process.env.NOMI_AGENT_SESSION_FILE,'utf8'));record({phase:'worker',task:session.taskId});
  if(session.taskId==='a')fs.writeFileSync('a.txt','changed');
  else {assert.equal(session.taskId,'check');assert.equal(fs.readFileSync('a.txt','utf8'),'changed');}
  fs.writeFileSync('.nomi-task-result.json',JSON.stringify({summary:'Verified fixture artifact',verified:true,evidence:['Read a.txt and compared its exact expected content changed']}));
 }
 console.log('Offline fixture complete');
});`);
  const child = spawn(process.execPath, [path.resolve(__dirname, '../bin/idea-pipeline.cjs'), '--repo-root', repoRoot, 'goal', 'run', '--goal-file', goalFile,
    '--config', configFile, '--store-root', storeRoot, '--run-id', 'cli-reviewed', '--reuse-workflow', sourceFile, '--workflow-need-approval'],
  { cwd: directory, env: { ...process.env, NOMI_IDEA_PIPELINE_CLI_AGENTS: JSON.stringify({ [agent]: { command: process.execPath, args: [script], prompt: 'stdin' } }) }, stdio: ['pipe', 'pipe', 'pipe'] });
  const events: Record<string, any>[] = [], waiters = new Map<string, {resolve:(value:Record<string, any>)=>void;reject:(error:Error)=>void;timer:NodeJS.Timeout}>();
  let pending = '', stderr = '', closed = false;
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8'); child.stderr.on('data', chunk => { stderr += chunk; });
  child.stdout.on('data', chunk => {
    pending += chunk; let newline: number;
    while ((newline = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, newline); pending = pending.slice(newline + 1); if (!line.trim()) continue;
      try { const event = JSON.parse(line); events.push(event); const waiter = waiters.get(event.type); if (waiter) { clearTimeout(waiter.timer);waiters.delete(event.type);waiter.resolve(event); } }
      catch { for (const waiter of waiters.values()) waiter.reject(new Error(`Non-JSON CLI output: ${line}`)); }
    }
  });
  const finished = new Promise<void>((resolve,reject)=>{ child.once('error',reject);child.once('close',()=>{closed=true;for(const waiter of waiters.values()){clearTimeout(waiter.timer);waiter.reject(new Error(`CLI closed before expected event: ${stderr}`));}resolve();}); });
  const waitFor = (type:string) => new Promise<Record<string,any>>((resolve,reject)=>{
    const existing=events.find(event=>event.type===type);if(existing){resolve(existing);return;}
    const timer=setTimeout(()=>{waiters.delete(type);reject(new Error(`Timed out waiting for ${type}: ${stderr}`));},10000);waiters.set(type,{resolve,reject,timer});
  });
  t.after(async()=>{
    for(const waiter of waiters.values())clearTimeout(waiter.timer);
    if(!closed)child.kill('SIGINT');await finished;
    assert.equal(path.dirname(directory),os.tmpdir());fs.rmSync(directory,{recursive:true,force:true});
  });
  const ready=await waitFor('goal.review.ready');
  assert.equal(ready.approvalRequired,true);assert.equal(fs.existsSync(counterFile),false,'no worker or planner is called before approval');
  assert.equal(fs.readFileSync(path.join(repoRoot,'a.txt'),'utf8'),'baseline');
  const url=new URL(ready.url),headers={Authorization:`Bearer ${url.hash.slice(1)}`,'Content-Type':'application/json'};
  const source=await(await fetch(`${url.origin}/api/workflow-source`,{headers})).json() as {review:{revision:number;sourceHash:string;planHash:string};canApprove:boolean};
  assert.equal(source.canApprove,true);assert.equal(fs.existsSync(counterFile),false);
  const approval=await fetch(`${url.origin}/api/workflow-approval`,{method:'POST',headers,body:JSON.stringify({expectedRevision:source.review.revision,sourceHash:source.review.sourceHash,planHash:source.review.planHash,decision:'approve'})});
  assert.equal(approval.status,200,await approval.text());
  const result=await waitFor('goal.result');assert.equal(result.status,'succeeded');assert.equal(typeof result.retrospectiveFile,'string');
  const calls=fs.readFileSync(counterFile,'utf8').trim().split('\n').map(line=>JSON.parse(line));
  assert.deepEqual(calls.map(call=>call.phase),['worker','worker','review']);assert.deepEqual(calls.slice(0,2).map(call=>call.task),['a','check']);
  const request=JSON.parse(fs.readFileSync(reviewRequestFile,'utf8'));assert.equal(request.previousYaml,yaml);assert.equal(request.input.authorizedGoal,goal);
  const retrospective=JSON.parse(fs.readFileSync(result.retrospectiveFile,'utf8'));assert(retrospective.candidate,retrospective.candidateError);assert.equal(retrospective.candidate.executionVerified,false);
  const candidate=parse(fs.readFileSync(retrospective.candidate.file,'utf8'));
  assert.equal(candidate.description,'Writer followed by explicit acceptance, reviewed against terminal evidence');
  assert.deepEqual(candidate.nodes[0].inputs,parse(yaml).nodes[0].inputs);
  assert.equal(fs.readFileSync(sourceFile,'utf8'),yaml);assert.equal(fs.readFileSync(path.join(repoRoot,'a.txt'),'utf8'),'changed');
  assert.equal((await fetch(url.origin)).status,200,'CLI keeps its viewer available after goal.result');
  child.kill('SIGINT');await finished;assert.equal(stderr,'');
  await assert.rejects(fetch(url.origin,{signal:AbortSignal.timeout(1000)}),'the fixture viewer closes with its own CLI process');
});
