import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { stringify } from 'yaml';
import { runGoalCli } from '../src/cli/goalRun';
import { runGoalOutputCli } from '../src/cli/goalOutput';

test('goal CLI plans and executes actual registered CLI subprocesses and the packaged coordination client', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-goal-cli-')), repo = path.join(root, 'repo');
  fs.mkdirSync(repo); fs.writeFileSync(path.join(repo, 'source.txt'), 'old');
  const script = path.join(root, 'agent.cjs'), proposed = path.join(root, 'proposed.yaml'), count = path.join(root, 'calls.txt');
  const client = path.resolve(__dirname, '../src/skills/agent-coordination/scripts/client.cjs');
  const goal = path.join(root, 'goal.txt'), config = path.join(root, 'config.json');
  fs.writeFileSync(goal, 'Replace source.txt with validated output.');
  fs.writeFileSync(proposed, stringify({ name:'cli-goal', version:'1', description:'Offline real CLI integration',
    input:{type:'object',properties:{goal:{type:'string'}},required:['goal'],additionalProperties:false},
    output:{type:'object',properties:{result:{type:'object'}},required:['result'],additionalProperties:false},outputs:{result:{node:'verify'}},
    nodes:[{name:'work',type:'code',function:'worker',inputs:{task:{value:'Replace source.txt'},writeScope:{value:['source.txt']},readOnly:{value:false}}},
      {name:'verify',type:'code',function:'goal-verify',depends_on:['work'],inputs:{task:{value:'Check source.txt'},writeScope:{value:[]},readOnly:{value:true}}}] }));
  fs.writeFileSync(script, `const fs=require('node:fs'), assert=require('node:assert/strict'), {spawnSync}=require('node:child_process');
let prompt='';process.stdin.on('data',c=>prompt+=c);process.stdin.on('end',()=>{
  fs.appendFileSync(${JSON.stringify(count)},'call\\n');
  if(!process.env.NOMI_AGENT_SESSION_FILE){
    assert.ok(fs.existsSync('request.json'));assert.ok(prompt.includes('Only plan.'));
    fs.writeFileSync('proposal.json',JSON.stringify({yaml:fs.readFileSync(${JSON.stringify(proposed)},'utf8'),rationale:'Write then verify'}));
  }else{
    const session=JSON.parse(fs.readFileSync(process.env.NOMI_AGENT_SESSION_FILE,'utf8'));
    const status=spawnSync(process.execPath,[${JSON.stringify(client)},'status'],{encoding:'utf8'});assert.equal(status.status,0,status.stderr);
    assert.ok(JSON.parse(status.stdout).tasks[session.taskId]);
    if(session.taskId==='work'){
      const sent=spawnSync(process.execPath,[${JSON.stringify(client)},'send','verify','source updated','--key','source-ready'],{encoding:'utf8'});assert.equal(sent.status,0,sent.stderr);
      fs.writeFileSync('source.txt','validated');
    }else{
      const inbox=spawnSync(process.execPath,[${JSON.stringify(client)},'inbox'],{encoding:'utf8'});assert.equal(inbox.status,0,inbox.stderr);
      assert.equal(JSON.parse(inbox.stdout).messages[0].body,'source updated');assert.equal(fs.readFileSync('source.txt','utf8'),'validated');
      fs.writeFileSync('.nomi-task-result.json',JSON.stringify({summary:'validated source',verified:true,evidence:['Read source.txt and asserted exact expected bytes']}));
    }
  }
  console.log('offline fixture completed');
});`);
  fs.writeFileSync(config, JSON.stringify({repoRoot:repo,planner:{agent:'fixture'},agents:{worker:{agent:'fixture'}},verifier:'worker',allowedWritePaths:['source.txt']}));
  const previous = process.env.NOMI_IDEA_PIPELINE_CLI_AGENTS, log = console.log; const logs: string[] = [];
  process.env.NOMI_IDEA_PIPELINE_CLI_AGENTS = JSON.stringify({fixture:{command:process.execPath,args:[script]}});
  console.log = (...values: unknown[]) => {logs.push(values.map(String).join(' '));};
  t.after(()=>{console.log=log; if(previous===undefined) delete process.env.NOMI_IDEA_PIPELINE_CLI_AGENTS; else process.env.NOMI_IDEA_PIPELINE_CLI_AGENTS=previous;
    assert.equal(path.dirname(root),os.tmpdir());fs.rmSync(root,{recursive:true,force:true});});
  const args=['run','--goal-file',goal,'--config',config,'--store-root',path.join(root,'state'),'--run-id','cli'];
  assert.equal(await runGoalCli(args),0);
  assert.equal(fs.readFileSync(path.join(repo,'source.txt'),'utf8'),'validated');
  const result=logs.map(line=>JSON.parse(line)).find(value=>value.type==='goal.result');
  assert.equal(result.status,'succeeded');assert.equal(result.output.result.verified,true);assert(fs.existsSync(result.yamlFile));
  assert.equal(await runGoalOutputCli(['--store-root',path.join(root,'state'),'--run-id','cli','--node','work','--limit','1']),0);
  const page = JSON.parse(logs.at(-1)!);
  assert.equal(page.output.identity.nodePath,'work'); assert.equal(page.output.complete,true); assert.equal(page.output.hasMore,true);
  assert.equal(page.attempts.length,1);
  assert.equal(await runGoalCli([...args,'--resume']),0);
  assert.equal(fs.readFileSync(count,'utf8').trim().split('\n').length,3,'resume does not spawn any completed CLI');
});

test('goal CLI rejects missing, duplicated and unknown options before reading inputs', async () => {
  await assert.rejects(runGoalCli(['run']),/requires/);
  await assert.rejects(runGoalCli(['run','--config','one','--config','two']),/Invalid/);
  await assert.rejects(runGoalCli(['run','--resume','--resume']),/Invalid/);
  await assert.rejects(runGoalCli(['run','--shell','powershell']),/Invalid/);
  await assert.rejects(runGoalOutputCli([]),/requires/);
  await assert.rejects(runGoalOutputCli(['--node','one','--node','two']),/Invalid/);
  await assert.rejects(runGoalOutputCli(['--session','credentials.json']),/Invalid/);
});
