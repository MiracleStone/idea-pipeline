#!/usr/bin/env node
'use strict';
// Manual built-package smoke: no external model calls; evidence is intentionally retained.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

async function fixtureAgent() {
  const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
  const { execFileSync } = require('node:child_process');
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk;
  const model = process.argv[process.argv.indexOf('--model') + 1];
  const isPlanner = fs.existsSync('request.json');
  const taskId = isPlanner ? 'planner' : JSON.parse(fs.readFileSync(process.env.NOMI_AGENT_SESSION_FILE, 'utf8')).taskId;
  fs.appendFileSync(process.env.NOMI_GOAL_SMOKE_CALLS, JSON.stringify({ taskId, model }) + '\n');
  if (isPlanner) {
    assert.match(prompt, /proposal\.json/);
    fs.writeFileSync('proposal.json', JSON.stringify({ yaml: fs.readFileSync(process.env.NOMI_GOAL_SMOKE_YAML, 'utf8'), rationale: 'One implementation task followed by read-only acceptance verification.' }));
    return;
  }
  const match = /^Client command: ("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*")$/m.exec(prompt);
  assert.ok(match, 'host prompt must supply absolute Node and packaged client paths');
  const node = JSON.parse(match[1]), client = JSON.parse(match[2]);
  assert.ok(path.isAbsolute(node) && path.isAbsolute(client));
  assert.equal(client, process.env.NOMI_GOAL_SMOKE_CLIENT);
  const call = (...args) => JSON.parse(execFileSync(node, [client, ...args], { encoding: 'utf8', timeout: 10000, windowsHide: true }));
  const status = call('status');
  assert.ok(status.tasks.implement && status.tasks.verify);
  if (taskId === 'implement') {
    fs.writeFileSync('source.txt', 'implemented and verified\n');
    call('send', 'verify', 'source.txt is ready', '--key', 'source-ready-v1');
    assert.equal(call('inbox', '--after', '0').messages.length, 0);
  } else {
    assert.equal(taskId, 'verify');
    assert.equal(fs.readFileSync('source.txt', 'utf8'), 'implemented and verified\n');
    const inbox = call('inbox', '--after', '0');
    assert.equal(inbox.messages[0].body, 'source.txt is ready');
    call('send', 'implement', 'Acceptance checks passed', '--key', 'acceptance-v1');
    fs.writeFileSync('.nomi-task-result.json', JSON.stringify({ summary: 'Packaged goal acceptance passed', verified: true, evidence: ['Read source.txt and compared its exact content', 'Used packaged coordination client for status, send and inbox'] }));
  }
}

async function main() {
  const repoRoot = path.resolve(__dirname, '../..');
  const evidenceParent = path.join(repoRoot, 'test-results', 'idea-pipeline');
  fs.mkdirSync(evidenceParent, { recursive: true });
  // Retain a descriptive prefix to cover Windows snapshot process-launch paths.
  const evidence = fs.mkdtempSync(path.join(evidenceParent, 'goal-installed-smoke-'));
  fs.writeFileSync(path.join(evidence, 'ownership.json'), JSON.stringify({ absolutePath: evidence, task: 'autonomous-goal-orchestration', purpose: 'Retained built-package subprocess acceptance evidence and reproducible fixtures', createdAt: new Date().toISOString() }, null, 2));
  console.log(`Evidence: ${evidence}`);
  const sourceRoot = path.join(evidence, 'fixture-repo'), storeRoot = path.join(evidence, 'store');
  fs.mkdirSync(sourceRoot);
  fs.writeFileSync(path.join(sourceRoot, 'source.txt'), 'original\n');
  const yamlFile = path.join(evidence, 'fixture-workflow.yaml');
  fs.writeFileSync(yamlFile, JSON.stringify({ name: 'installed-goal-smoke', version: '1', description: 'Built package agent and coordination acceptance',
    input: { type: 'object', properties: { goal: { type: 'string' } }, required: ['goal'], additionalProperties: false },
    output: { type: 'object', properties: { result: { type: 'object' } }, required: ['result'], additionalProperties: false },
    outputs: { result: { node: 'verify' } }, nodes: [
      { name: 'implement', type: 'code', function: 'worker', inputs: { task: { value: 'Update source.txt to implemented and verified followed by a newline.' }, writeScope: { value: ['source.txt'] }, readOnly: { value: false } } },
      { name: 'verify', type: 'code', function: 'goal-verify', depends_on: ['implement'], inputs: { task: { value: 'Check source.txt exact expected content and report acceptance evidence.' }, writeScope: { value: [] }, readOnly: { value: true } } },
    ] }, null, 2));
  const fixture = path.join(evidence, 'fixture-agent.cjs');
  fs.writeFileSync(fixture, `(${fixtureAgent.toString()})().catch(error => { console.error(error.message); process.exitCode = 1; });\n`);
  const goalFile = path.join(evidence, 'goal.txt'), configFile = path.join(evidence, 'goal-config.json'), callsFile = path.join(evidence, 'agent-calls.jsonl');
  fs.writeFileSync(goalFile, 'Update source.txt to implemented and verified followed by a newline, then verify the result.');
  fs.writeFileSync(configFile, JSON.stringify({ repoRoot: sourceRoot, planner: { agent: 'smoke-fixture', model: 'fixture-planner' }, agents: { worker: { agent: 'smoke-fixture', model: 'fixture-worker', capacity: 1 }, reviewer: { agent: 'smoke-fixture', model: 'fixture-verifier', capacity: 1 } }, verifier: 'reviewer', maxConcurrency: 2, timeoutMs: 30000, planningTimeoutMs: 30000, allowedWritePaths: ['source.txt'], workspace: { includePaths: ['source.txt'] } }, null, 2));
  const packageRoot = path.resolve(__dirname, '../..');
  const client = path.join(packageRoot, 'dist', 'skills', 'agent-coordination', 'scripts', 'client.cjs');
  assert.ok(fs.existsSync(client), 'build the package before running this smoke');
  const env = { ...process.env, NOMI_IDEA_PIPELINE_CLI_AGENTS: JSON.stringify({ 'smoke-fixture': { command: process.execPath, args: [fixture], modelArgs: ['--model'] } }), NOMI_GOAL_SMOKE_CALLS: callsFile, NOMI_GOAL_SMOKE_YAML: yamlFile, NOMI_GOAL_SMOKE_CLIENT: client };
  const args = [path.join(packageRoot, 'bin', 'idea-pipeline.cjs'), 'goal', 'run', '--goal-file', goalFile, '--config', configFile, '--store-root', storeRoot, '--run-id', 'installed-smoke'];
  const execute = (label, extra = []) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...args, ...extra], { cwd: sourceRoot, env, windowsHide: true });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => {
      fs.writeFileSync(path.join(evidence, `${label}.stdout.jsonl`), stdout);
      fs.writeFileSync(path.join(evidence, `${label}.stderr.txt`), stderr);
      if (code !== 0) return reject(new Error(`${label} exited ${code}: ${stderr}; evidence ${evidence}`));
      try {
        const result = stdout.trim().split(/\r?\n/).map(line => JSON.parse(line)).find(item => item.type === 'goal.result');
        assert.equal(result.status, 'succeeded'); assert.equal(result.output.result.verified, true);
        resolve(result);
      } catch (error) { reject(error); }
    });
  });
  const initial = await execute('initial');
  assert.equal(fs.readFileSync(path.join(sourceRoot, 'source.txt'), 'utf8'), 'implemented and verified\n');
  const resumed = await execute('resume', ['--resume']);
  const calls = fs.readFileSync(callsFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(calls, [{ taskId: 'planner', model: 'fixture-planner' }, { taskId: 'implement', model: 'fixture-worker' }, { taskId: 'verify', model: 'fixture-verifier' }]);
  assert.equal(initial.planHash, resumed.planHash);
  fs.writeFileSync(path.join(evidence, 'summary.json'), JSON.stringify({ succeeded: true, executable: args[0], client, initial, resumed, calls, evidence }, null, 2));
  console.log(`Passed: automatic execution and resume, exactly 3 agent calls. Evidence retained: ${evidence}`);
}
main().catch(error => { console.error(error.stack || error.message); process.exitCode = 1; });
