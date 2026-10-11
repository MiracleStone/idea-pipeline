#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createRequire } = require('node:module');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');

async function waitForClose(closed, milliseconds) {
  let timer;
  try { return await Promise.race([closed, new Promise(resolve => { timer = setTimeout(() => resolve('pending'), milliseconds); })]); }
  finally { clearTimeout(timer); }
}
function recordStream(stream, maximum = 64 * 1024) {
  let text = '', bytes = 0;
  stream?.on('data', chunk => {
    bytes += chunk.length;
    if (bytes <= maximum) text += chunk.toString('utf8');
  });
  return () => ({ text, bytes, truncated: bytes > maximum });
}

async function main() {
  assert.equal(process.argv.length, 3, 'Use installed-command-smoke.cjs <installed-package-directory>');
  const installedRoot = fs.realpathSync(path.resolve(process.argv[2]));
  const requireInstalled = createRequire(path.join(installedRoot, 'package.json'));
  const source = path.join(installedRoot, 'source');
  const evidenceRoot = path.join(installedRoot, `command-smoke-${randomUUID()}`);
  fs.mkdirSync(evidenceRoot);
  fs.mkdirSync(source, { recursive: true });
  const inputFile = path.join(source, 'input.txt');
  // A fresh installation probe owns this input; an existing file is never discarded.
  fs.writeFileSync(inputFile, 'original', { flag: 'wx' });
  process.env.NOMI_IDEA_PIPELINE_REPO_ROOT = source;
  const pipeline = requireInstalled('@nomi-ai/idea-pipeline');
  const workflow = requireInstalled('@nomi-ai/workflow');
  const client = requireInstalled('@nomi/agent-link/client');
  const { createAgentLinkServer } = requireInstalled('@nomi/agent-link');
  const entrypoint = requireInstalled.resolve('@nomi-ai/idea-pipeline');
  const packageRoot = path.dirname(path.dirname(entrypoint));
  const helperBin = path.join(packageRoot, 'bin', 'idea-pipeline.cjs');
  const esmEntrypoint = path.join(packageRoot, 'dist', 'index.mjs');
  assert(fs.existsSync(helperBin));
  assert(fs.existsSync(esmEntrypoint));
  const server = createAgentLinkServer({ stateDir: path.join(evidenceRoot, 'server') });
  let helper, helperClosed, readHelperStdout = () => ({}), readHelperStderr = () => ({});
  let evidence;
  try {
    const address = await server.listen();
    const url = `http://127.0.0.1:${address.port}`;
    const controllerConfig = path.join(evidenceRoot, 'controller.json');
    const peerConfig = path.join(evidenceRoot, 'peer.json');
    const config = { url, token: server.controllerToken, peerId: 'controller' };
    client.saveConfig(controllerConfig, config);
    const peer = await client.pair({ url, invite: server.invite, name: 'installed-command-helper', configPath: peerConfig });
    const stages = path.join(evidenceRoot, 'stages');
    helper = spawn(process.execPath, [helperBin, 'remote-helper', '--config', peerConfig,
      '--store-root', path.join(evidenceRoot, 'helper'), '--workspace-root', stages, '--poll-ms', '30'], {
      cwd: source, env: process.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], shell: false,
    });
    readHelperStdout = recordStream(helper.stdout);
    readHelperStderr = recordStream(helper.stderr);
    let helperExit;
    helperClosed = new Promise(resolve => {
      helper.once('error', error => { helperExit = { error: error.message }; resolve(helperExit); });
      helper.once('close', (code, signal) => { helperExit = { code, signal }; resolve(helperExit); });
    });
    const deadline = Date.now() + 20_000;
    let ready = false;
    while (!ready && Date.now() < deadline) {
      assert.equal(helperExit, undefined, `Packaged helper exited before readiness: ${JSON.stringify(helperExit)}; ${readHelperStderr().text}`);
      const inbox = await client.receive(config, { waitMs: 50 });
      ready = inbox.messages.some(message => message.type === 'helper.ready' && message.from === peer.peerId);
    }
    assert(ready, 'Packaged remote-helper must acquire its mailbox and announce readiness');
    const target = { type: 'agent-link', configFile: controllerConfig, peerId: peer.peerId,
      storeDir: path.join(evidenceRoot, 'controller'), includePaths: ['input.txt'] };
    const logs = [], progress = [];
    const expected = 'installed remote command 雪\n$(literal)';
    const commandStore = new workflow.MemoryWorkflowStore(), commandRegistry = new workflow.WorkflowRegistry(commandStore);
    const commandCapability = pipeline.createRemoteCliWorkflowCapability({ repoRoot: source, timeoutMs: 15_000,
      targetName: 'installed-loopback', target });
    const commandPlan = await workflow.compileWorkflowPlan(JSON.stringify({
      name: 'installed-remote-cli', version: '1', description: 'Execute a packaged native remote-cli node over paired HTTP',
      input: { type: 'object', required: ['text'], properties: { text: { type: 'string' } }, additionalProperties: false },
      output: { type: 'object' }, outputs: { result: { node: 'invoke' } },
      nodes: [{ name: 'invoke', type: 'remote-cli', inputs: {
        command: { value: process.execPath }, args: { value: ['-e',
          'let data="";process.stdin.setEncoding("utf8");process.stdin.on("data",c=>data+=c);process.stdin.on("end",()=>{console.log("installed-command-running");setTimeout(()=>{require("node:fs").writeFileSync("input.txt",data);process.stderr.write("installed-command-diagnostic");},100);});'] },
        stdin: { input: 'text' },
      } }],
    }), { registry: commandRegistry, capabilities: [commandCapability], policy: { allowedEffects: commandCapability.effects } });
    const commandRun = await workflow.executeWorkflowPlan({ plan: commandPlan, store: commandStore,
      capabilities: [commandCapability], input: { text: expected }, runId: `installed-command-${path.basename(evidenceRoot)}`,
      onEvent: event => {
        if (event.type !== 'capability_event') return;
        if (event.data.type === 'command.log') logs.push(event.data.message);
        if (event.data.type === 'command.progress') progress.push(event.data);
      } });
    assert.equal(commandRun.status, 'succeeded', commandRun.error);
    const result = commandRun.output.result;
    assert.equal(result.ok, true, result.summary);
    assert.equal(result.exitCode, 0);
    assert.equal(result.cleanupPending, undefined);
    assert.equal(result.stdout, 'installed-command-running\n');
    assert.equal(result.stderr, 'installed-command-diagnostic');
    assert.equal(result.usage, undefined);
    assert.equal(fs.readFileSync(inputFile, 'utf8'), expected);
    assert(logs.some(message => message.includes('installed-command-running')));
    assert(progress.some(event => event.state === 'running'));
    assert(progress.some(event => event.state === 'completed'));
    assert.deepEqual(fs.readdirSync(stages), []);

    // Absolute ESM import and asset lookup work while cwd is outside the install.
    assert.notEqual(path.resolve(process.cwd()), installedRoot);
    const esm = await import(pathToFileURL(esmEntrypoint).href);
    const templateNames = ['codex', 'claude-code', 'pi'];
    for (const name of templateNames) {
      const yaml = esm.loadRemoteCliTemplate(name);
      assert.match(yaml, new RegExp(`name: ${name}`));
      assert.match(yaml, /type: remote-cli/);
      assert.doesNotMatch(yaml, /nodes:|outputs?:/);
    }
    const store = new workflow.MemoryWorkflowStore(), registry = new workflow.WorkflowRegistry(store);
    const remoteCliTemplates = new workflow.RemoteCliTemplateRegistry(store);
    const registered = await esm.registerRemoteCliTemplates(remoteCliTemplates);
    assert.deepEqual(registered.map(template => template.definition.name), templateNames);
    const capability = esm.createRemoteCliWorkflowCapability({ repoRoot: source, timeoutMs: 15_000, target });
    const definition = {
      name: 'installed-templates', version: '1', description: 'Compile installed command templates without model execution',
      input: { type: 'object', additionalProperties: false }, output: { type: 'object' },
      outputs: Object.fromEntries(templateNames.map((name, index) => [name, { node: `task-${index}` }])),
      nodes: templateNames.map((name, index) => ({ name: `task-${index}`, type: 'remote-cli',
        template: { name, version: '1' }, inputs: {
          prompt: { value: 'Template compile only; do not invoke models' },
          modelArgs: { value: ['--model', 'compile-only-model'] },
        } })),
    };
    // JSON is valid YAML and keeps this probe dependent only on public runtime packages.
    const plan = await workflow.compileWorkflowPlan(JSON.stringify(definition), {
      registry, remoteCliTemplates, capabilities: [capability], policy: { allowedEffects: capability.effects },
    });
    assert.equal(plan.workflows[plan.root].definition.name, 'installed-templates');
    assert.equal(Object.keys(plan.workflows[plan.root].children).length, 0);
    assert.equal(Object.keys(plan.workflows[plan.root].remoteCliTemplates).length, 3);
    const esmLaunch = esm.remoteLaunchCommand(target);
    assert.equal(esmLaunch.command, process.execPath);
    assert.equal(path.basename(esmLaunch.args[0]), 'remote-command-proxy.cjs');
    assert(fs.existsSync(esmLaunch.args[0]));
    evidence = { ok: true, installedRoot, evidenceRoot, helper: 'packaged CLI process', transport: 'paired HTTP with packaged fixed proxy',
      command: 'Node.js', modelsInvoked: 0, stdout: result.stdout, stderr: result.stderr,
      fileReturned: 'source/input.txt', progressStates: [...new Set(progress.map(event => event.state))],
      nodeType: 'remote-cli', commandPlanHash: commandPlan.hash,
      cjs: true, esm: true, compiledTemplates: templateNames, planHash: plan.hash };
  } finally {
    if (helper && helper.exitCode === null && helper.signalCode === null) helper.kill('SIGTERM');
    if (helperClosed) {
      const first = await waitForClose(helperClosed, 6000);
      if (first === 'pending') { helper.kill('SIGKILL'); assert.notEqual(await waitForClose(helperClosed, 3000), 'pending', 'Owned smoke-test helper did not close'); }
    }
    await server.close();
    if (evidence) {
      evidence.helperOutput = { stdout: readHelperStdout(), stderr: readHelperStderr() };
      fs.writeFileSync(path.join(evidenceRoot, 'result.json'), `${JSON.stringify(evidence, null, 2)}\n`);
    }
  }
  process.stdout.write(`${JSON.stringify({ ok: true, modelsInvoked: 0, cjs: true, esm: true,
    templates: evidence.compiledTemplates.length, progress: evidence.progressStates, evidence: path.join(evidenceRoot, 'result.json') })}\n`);
}

main().catch(error => { process.stderr.write(`${error.stack || error.message}\n`); process.exitCode = 1; });
