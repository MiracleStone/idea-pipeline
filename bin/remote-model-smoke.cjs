#!/usr/bin/env node
'use strict';

// One explicitly authorized adapter invocation. This is not a mailbox worker.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const { PassThrough, Writable } = require('node:stream');

const SHA = /^[a-f0-9]{64}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SUBSCRIPTION_FLAG = 'NOMI_IDEA_PIPELINE_SUBSCRIPTION_ONLY';
const MAX_EVIDENCE_BYTES = 4 * 1024 * 1024;
const OUTPUT_NAME = 'remote-model-result.json';

class SmokeError extends Error {
  constructor(code) { super(code); this.code = code; }
}
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
function checkedPath(target) {
  const absolute = path.resolve(target), parsed = path.parse(absolute);
  let current = parsed.root;
  for (const component of absolute.slice(parsed.root.length).split(path.sep)) {
    current = path.join(current, component);
    if (fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) throw new SmokeError('linked-path-refused');
  }
  return absolute;
}
function readFile(target, maximum) {
  const file = checkedPath(target), stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > maximum) throw new SmokeError('invalid-or-oversized-input-file');
  return fs.readFileSync(file);
}
function integrity(target, expected, maximum) {
  if (!SHA.test(expected ?? '')) throw new SmokeError('missing-artifact-sha256');
  const bytes = readFile(target, maximum);
  if (hash(bytes) !== expected) throw new SmokeError('artifact-sha256-mismatch');
  return bytes;
}
function validateTask(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !['requestId', 'nonce', 'modelPrompt', 'maxModelCalls', 'timeoutMs', 'agent', 'model'].includes(key))
    || !ID.test(value.requestId ?? '') || typeof value.nonce !== 'string' || !/^[A-Za-z0-9._:-]{16,128}$/.test(value.nonce)
    || typeof value.modelPrompt !== 'string' || !value.modelPrompt.trim() || value.modelPrompt.length > 16 * 1024
    // Historical field: one CLI/adapter invocation can make multiple provider turns.
    || value.maxModelCalls !== 1 || value.timeoutMs !== 90_000) throw new SmokeError('invalid-single-invocation-task');
  if (value.agent !== undefined && (typeof value.agent !== 'string' || !AGENT_ID.test(value.agent)
    || ['mock', '__proto__', 'prototype', 'constructor'].includes(value.agent))) throw new SmokeError('real-backend-required');
  if (value.model !== undefined && (typeof value.model !== 'string' || !value.model.trim() || value.model.length > 1024
    || value.model.startsWith('-') || /[\x00-\x1f]/.test(value.model))) throw new SmokeError('invalid-model-selection');
  return value;
}
function syncDirectory(directory) {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function privateDirectory(directory) {
  checkedPath(directory);
  if (path.resolve(directory) === path.parse(path.resolve(directory)).root) throw new SmokeError('invalid-private-directory');
  const created = []; let ancestor = path.resolve(directory);
  while (!fs.existsSync(ancestor)) { created.push(ancestor); ancestor = path.dirname(ancestor); }
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const fresh of created.reverse()) syncDirectory(path.dirname(fresh));
  if (!fs.lstatSync(directory).isDirectory()) throw new SmokeError('invalid-private-directory');
  if (process.platform !== 'win32') { fs.chmodSync(directory, 0o700); return; }
  try {
    const options = { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 };
    const sid = /S-1-\d+(?:-\d+)+/.exec(execFileSync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], { ...options, encoding: 'utf8' }))?.[0];
    if (!sid) throw new Error('SID unavailable');
    const script = "$ErrorActionPreference='Stop'; $acl=[System.Security.AccessControl.DirectorySecurity]::new(); "
      + "$acl.SetAccessRuleProtection($true,$false); $flags=[System.Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit'; "
      + "foreach($sid in @($env:NOMI_SMOKE_ACL_SID,'S-1-5-18')) { $account=[System.Security.Principal.SecurityIdentifier]::new($sid); "
      + "$acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($account,'FullControl',$flags,'None','Allow')) }; "
      + "[System.IO.Directory]::SetAccessControl($env:NOMI_SMOKE_ACL_DIRECTORY,$acl)";
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      ...options, env: { ...process.env, NOMI_SMOKE_ACL_SID: sid, NOMI_SMOKE_ACL_DIRECTORY: directory },
    });
  } catch { throw new SmokeError('private-storage-permissions-unavailable'); }
}
function saveJson(target, value) {
  checkedPath(target);
  const temporary = `${target}.${randomBytes(12).toString('hex')}.tmp`;
  let fd;
  try {
    fd = fs.openSync(temporary, 'wx', 0o600); fs.writeFileSync(fd, JSON.stringify(value)); fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined; checkedPath(target); fs.renameSync(temporary, target);
    // The directory entry, not merely the file bytes, must survive a POSIX crash.
    syncDirectory(path.dirname(target));
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}
function commandOutput(command, args, env) {
  try {
    return execFileSync(command, args, { env, shell: false, windowsHide: true, encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000, maxBuffer: 32 * 1024 });
  } catch { throw new SmokeError('backend-noninteractive-preflight-failed'); }
}
function findWindowsCodex(env) {
  let shims;
  try { shims = execFileSync('where.exe', ['codex.cmd'], { env, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 }).trim().split(/\r?\n/); }
  catch { shims = []; }
  const architecture = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  for (const shim of shims) {
    const modules = path.join(path.dirname(shim), 'node_modules', '@openai');
    for (const packageName of ['codex', `codex-win32-${process.arch}`]) {
      const executable = path.join(modules, packageName, 'vendor', `${architecture}-pc-windows-msvc`, 'codex', 'codex.exe');
      try { if (fs.lstatSync(checkedPath(executable)).isFile()) return executable; } catch {}
    }
  }
  if (env.LOCALAPPDATA) {
    const desktopBin = path.join(env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin');
    try {
      checkedPath(desktopBin);
      const builds = fs.readdirSync(desktopBin, { withFileTypes: true }).filter(entry => entry.isDirectory() && !entry.isSymbolicLink()).slice(0, 64)
        .map(entry => path.join(desktopBin, entry.name)).sort((left, right) => fs.statSync(right).mtimeMs - fs.statSync(left).mtimeMs);
      for (const build of builds) {
        const executable = path.join(build, 'codex.exe');
        if (fs.lstatSync(checkedPath(executable), { throwIfNoEntry: false })?.isFile()) return executable;
      }
    } catch { /* An absent optional desktop installation is expected. */ }
  }
  return undefined;
}
/** No inference, key reads, sign-in, installation, or shell fallback. */
function preflight(agent, category, dependencies = {}) {
  const env = { ...(dependencies.env ?? process.env) };
  const apiVariables = agent === 'codex' ? ['CODEX_API_KEY', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_BASE_URL']
    : ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'OPENROUTER_API_KEY'];
  if (apiVariables.some(name => env[name]?.trim())) throw new SmokeError('api-auth-environment-refused');
  // Arbitrary registered CLIs have no standard non-inference --version command.
  // Never run their launch prefix before reserving the single invocation.
  if (!['codex', 'claude-code', 'pi', 'copilot', 'opencode'].includes(agent)) {
    if (category !== 'subscription') throw new SmokeError('explicit-local-subscription-category-required');
    return { authCategory: category, authSource: 'explicit-local-category' };
  }
  let command = dependencies.command ?? agent;
  const prefix = dependencies.prefixArgs ?? [];
  let version;
  try { version = commandOutput(command, [...prefix, '--version'], env); }
  catch (error) {
    if (process.platform !== 'win32' || agent !== 'codex' || dependencies.command) throw error;
    command = findWindowsCodex(env);
    if (!command) throw new SmokeError('codex-native-executable-unavailable');
    version = commandOutput(command, ['--version'], env);
  }
  const versionNumber = /\b\d+\.\d+(?:\.\d+)?(?:[-+][A-Za-z0-9.-]+)?\b/.exec(version)?.[0];
  if (!versionNumber) throw new SmokeError('backend-version-unrecognized');
  if (agent === 'codex') {
    let auth;
    try {
      // Codex normally reports status on stderr; capture it without exposing it.
      const result = require('node:child_process').spawnSync(command, [...prefix, 'login', 'status'], {
        env, shell: false, windowsHide: true, encoding: 'utf8', timeout: 10_000, maxBuffer: 32 * 1024,
      });
      if (result.error || result.status !== 0) throw new Error('status unavailable');
      auth = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
    } catch { throw new SmokeError('codex-auth-status-unavailable'); }
    if (!/Logged in using ChatGPT/i.test(auth) || /API\s*key|not\s+logged\s+in/i.test(auth)) throw new SmokeError('codex-chatgpt-auth-required');
    return { authCategory: 'chatgpt', authSource: 'cli-login-status', version: versionNumber,
      ...(path.isAbsolute(command) && !dependencies.command ? { pathPrefix: path.dirname(command) } : {}) };
  }
  if (category !== 'subscription') throw new SmokeError('explicit-local-subscription-category-required');
  return { authCategory: category, authSource: 'explicit-local-category', version: versionNumber };
}
function subscriptionCapability(pipeline, root) {
  if (typeof pipeline.buildCodexArgs !== 'function') throw new SmokeError('pipeline-subscription-guard-unavailable');
  const args = pipeline.buildCodexArgs({ repoRoot: root, isolatedWorkspace: true, env: { [SUBSCRIPTION_FLAG]: '1' } });
  const configs = args.filter((arg, index) => args[index - 1] === '-c');
  if (!configs.includes('model_provider="openai"') || !configs.includes('forced_login_method="chatgpt"')) throw new SmokeError('pipeline-subscription-guard-unavailable');
}
function validateOutput(terminal, task, baseline) {
  if (!terminal || terminal.type !== 'result' || terminal.baseSnapshotHash !== baseline
    || terminal.result?.ok !== true || terminal.result.exitCode !== 0 || terminal.result.cleanupPending) throw new SmokeError('backend-did-not-complete-successfully');
  if (!Array.isArray(terminal.changes) || terminal.changes.length !== 1) throw new SmokeError('unexpected-workspace-changes');
  const change = terminal.changes[0], file = change?.file;
  if (change?.path !== OUTPUT_NAME || change.beforeHash !== null || file?.path !== OUTPUT_NAME || file.executable === true
    || typeof file.content !== 'string' || file.content.length > 16 * 1024) throw new SmokeError('unexpected-workspace-changes');
  const bytes = Buffer.from(file.content, 'base64');
  if (bytes.length > 8192 || bytes.toString('base64') !== file.content || hash(bytes) !== file.hash) throw new SmokeError('model-output-hash-invalid');
  let output;
  try { output = JSON.parse(bytes.toString('utf8')); } catch { throw new SmokeError('model-output-json-invalid'); }
  if (!output || typeof output !== 'object' || Array.isArray(output) || output.nonce !== task.nonce || output.sum !== 95
    || (output.requestId !== undefined && output.requestId !== task.requestId)
    || Object.keys(output).some(key => !['requestId', 'nonce', 'sum', 'message'].includes(key))
    || (output.message !== undefined && (typeof output.message !== 'string' || output.message.length > 1000))) throw new SmokeError('model-output-nonce-or-sum-invalid');
  return output;
}

/** Dependency injection is for offline tests; the executable always loads the installed real helper. */
async function runRemoteModelSmoke(options, dependencies = {}) {
  const taskBytes = integrity(options.requestFile, options.requestSha256, 32 * 1024);
  let task;
  try { task = validateTask(JSON.parse(taskBytes)); } catch (error) { throw error instanceof SmokeError ? error : new SmokeError('invalid-task-json'); }
  if (task.agent && options.agent && task.agent !== options.agent) throw new SmokeError('workflow-agent-selection-conflict');
  options = { ...options, agent: task.agent ?? options.agent };
  if (typeof options.agent !== 'string' || !AGENT_ID.test(options.agent)
    || ['mock', '__proto__', 'prototype', 'constructor'].includes(options.agent)) throw new SmokeError('real-backend-required');
  integrity(options.client, options.clientSha256, 1024 * 1024);
  const client = dependencies.client ?? require(checkedPath(options.client));
  const config = client.loadConfig(checkedPath(options.config));
  if (!config.peerId || config.peerId === 'controller') throw new SmokeError('paired-peer-config-required');
  const channelHash = hash(JSON.stringify({ url: config.url, pin: config.pin ?? null, peerId: config.peerId,
    controllerId: config.controllerId ?? 'controller', tokenHash: hash(config.token) }));
  const requestHash = hash(taskBytes), root = path.resolve(options.ledgerDir ?? path.join(path.dirname(options.requestFile), 'remote-model-smoke-state'));
  privateDirectory(root);
  const runDir = path.join(root, hash(task.requestId)), ledgerPath = path.join(runDir, 'ledger.json');
  const message = (type, payload, suffix = type) => ({ to: 'controller', type, requestId: task.requestId,
    messageId: `smoke-${hash(`${task.requestId}:${suffix}`)}`, payload });
  let ledger;
  try { fs.mkdirSync(runDir, { mode: 0o700 }); syncDirectory(root); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    try { ledger = JSON.parse(readFile(ledgerPath, 8 * 1024 * 1024)); } catch { throw new SmokeError('existing-invocation-state-uncertain-not-retried'); }
    if (ledger.requestHash !== requestHash || ledger.agent !== options.agent || ledger.clientSha256 !== options.clientSha256
      || ledger.channelHash !== channelHash) throw new SmokeError('request-id-already-bound-not-retried');
    if (!['blocked', 'complete'].includes(ledger.state)) {
      const blocked = { requestId: task.requestId, ok: false, modelInvocations: ledger.state === 'invocation-started' ? 1 : 0,
        reason: 'existing-invocation-state-uncertain-not-retried' };
      await client.send(config, message('agent.blocked', blocked, 'duplicate-uncertain')); return { ...blocked, exitCode: 1 };
    }
    return deliver(ledger);
  }
  ledger = { formatVersion: 1, requestId: task.requestId, requestHash, clientSha256: options.clientSha256, channelHash,
    agent: options.agent, state: 'prepared', modelInvocations: 0 };
  saveJson(ledgerPath, ledger);
  const evidencePath = path.join(runDir, 'evidence.json');
  async function deliver(record) {
    if (record.evidencePath !== path.join(runDir, 'evidence.json')) throw new SmokeError('invalid-ledger-evidence-path');
    const bytes = readFile(record.evidencePath, MAX_EVIDENCE_BYTES + 64 * 1024);
    let evidence;
    try { evidence = JSON.parse(bytes); } catch { throw new SmokeError('completed-evidence-invalid-not-retried'); }
    if (!SHA.test(record.evidenceSha256 ?? '') || bytes.length !== record.evidenceSize || hash(bytes) !== record.evidenceSha256
      || evidence.requestId !== task.requestId || evidence.requestHash !== requestHash || evidence.agent !== options.agent
      || Object.entries(record.outcome ?? {}).some(([key, value]) => JSON.stringify(evidence[key]) !== JSON.stringify(value))) {
      const blocked = { requestId: task.requestId, ok: false, modelInvocations: record.modelInvocations,
        reason: 'completed-evidence-invalid-not-retried' };
      await client.send(config, message('agent.blocked', blocked, 'invalid-evidence')); return { ...blocked, exitCode: 1 };
    }
    if (!record.artifact) {
      const name = `model-smoke-${hash(task.requestId).slice(0, 16)}.json`;
      const receipt = await client.upload(config, { file: record.evidencePath, name, to: 'controller' });
      if (receipt.sha256 !== record.evidenceSha256 || receipt.size !== record.evidenceSize || receipt.name !== name) throw new SmokeError('evidence-upload-receipt-mismatch');
      record.artifact = receipt; saveJson(ledgerPath, record);
    }
    if (record.artifact.sha256 !== record.evidenceSha256 || record.artifact.size !== record.evidenceSize) throw new SmokeError('stored-evidence-receipt-mismatch');
    const payload = { ...record.outcome, artifact: record.artifact };
    await client.send(config, message(record.state === 'blocked' ? 'agent.blocked' : 'agent.result', payload));
    await client.send(config, message('task.result', payload));
    return { ...payload, exitCode: payload.ok ? 0 : 1 };
  }
  function finalize(outcome, frames = []) {
    outcome = { agent: options.agent, ...(task.model ? { model: task.model } : {}),
      ...(auth ? { authCategory: auth.authCategory, authSource: auth.authSource,
        ...(auth.version ? { backendVersion: auth.version } : {}) } : {}), ...outcome };
    const evidence = { formatVersion: 1, requestId: task.requestId, requestHash, agent: options.agent,
      ...outcome, frames };
    saveJson(evidencePath, evidence);
    const bytes = readFile(evidencePath, MAX_EVIDENCE_BYTES + 64 * 1024);
    ledger = { ...ledger, state: outcome.modelInvocations === 0 ? 'blocked' : 'complete', outcome, evidencePath,
      evidenceSha256: hash(bytes), evidenceSize: bytes.length };
    saveJson(ledgerPath, ledger);
  }
  let pipeline, auth;
  const workspaceRoot = path.join(runDir, 'workspaces');
  fs.mkdirSync(workspaceRoot, { mode: 0o700 });
  const savedRepoRoot = process.env.NOMI_IDEA_PIPELINE_REPO_ROOT;
  try {
    process.env.NOMI_IDEA_PIPELINE_REPO_ROOT = workspaceRoot;
    pipeline = dependencies.pipeline ?? require(path.join(checkedPath(options.runner), 'node_modules', '@nomi-ai', 'idea-pipeline'));
    if (typeof pipeline.runRemoteAgentStdio !== 'function') throw new SmokeError('pipeline-remote-helper-unavailable');
    if (options.agent === 'codex') subscriptionCapability(pipeline, workspaceRoot);
    let checks = dependencies.preflight;
    if (!checks && options.agent !== 'codex') {
      if (typeof pipeline.resolveLocalAgentLaunch !== 'function') throw new SmokeError('pipeline-cli-launch-inspection-unavailable');
      const launch = pipeline.resolveLocalAgentLaunch(options.agent);
      checks = { command: launch.command, prefixArgs: launch.prefixArgs };
    }
    auth = preflight(options.agent, options.authCategory, checks);
    ledger.auth = auth;
    ledger.accepted = message('task.accepted', { requestId: task.requestId, agent: options.agent,
      modelInvocations: 0, maxModelCalls: 1, timeoutMs: task.timeoutMs, authCategory: auth.authCategory, authSource: auth.authSource,
      ...(auth.version ? { version: auth.version } : {}),
      ...(task.model ? { model: task.model } : {}) });
    saveJson(ledgerPath, ledger);
    await client.send(config, ledger.accepted);
  } catch (error) {
    finalize({ requestId: task.requestId, ok: false, modelInvocations: 0,
      reason: error instanceof SmokeError ? error.code : 'preflight-or-delivery-failed' });
    return await deliver(ledger);
  } finally {
    if (savedRepoRoot === undefined) delete process.env.NOMI_IDEA_PIPELINE_REPO_ROOT;
    else process.env.NOMI_IDEA_PIPELINE_REPO_ROOT = savedRepoRoot;
  }
  const input = new PassThrough(), frames = [];
  let terminal, frameBytes = 0, line = '', lastSequence = 0, cancelled = false, protocolFailure;
  let sendQueue = Promise.resolve(), transportFailure;
  const scrub = text => typeof config.token === 'string' ? text.split(config.token).join('[redacted]') : text;
  const cancel = () => { if (!cancelled && !terminal) { cancelled = true; input.write(`${JSON.stringify({ type: 'cancel', requestId: task.requestId })}\n`); } };
  const output = new Writable({ write(chunk, _encoding, callback) {
    try {
      frameBytes += chunk.length;
      if (frameBytes > MAX_EVIDENCE_BYTES) throw new SmokeError('bounded-smoke-evidence-exceeded');
      line += chunk.toString('utf8');
      let newline;
      while ((newline = line.indexOf('\n')) !== -1) {
        const raw = line.slice(0, newline); line = line.slice(newline + 1);
        if (!raw.trim()) continue;
        const frame = JSON.parse(raw);
        if (frame.protocol !== 1 || frame.requestId !== task.requestId || frame.sequence !== lastSequence + 1 || terminal
          || !['progress', 'result'].includes(frame.type)) throw new SmokeError('invalid-helper-frame-sequence');
        lastSequence = frame.sequence;
        if (frame.type === 'progress' && typeof frame.message === 'string') frame.message = scrub(frame.message);
        if (frame.type === 'result' && typeof frame.result?.summary === 'string') frame.result.summary = scrub(frame.result.summary);
        frames.push(frame);
        if (frame.type === 'result') { terminal = frame; input.end(); }
        else sendQueue = sendQueue.then(async () => {
          if (!transportFailure) await client.send(config, message('task.progress', frame, `progress-${frame.sequence}`));
        }).catch(() => { transportFailure = true; cancel(); });
      }
      callback();
    } catch (error) { protocolFailure = error; cancel(); callback(error); }
  } });
  const signalHandlers = new Map();
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) { signalHandlers.set(signal, cancel); process.on(signal, cancel); }
  const inputFile = Buffer.from(JSON.stringify({ requestId: task.requestId, nonce: task.nonce }));
  const snapshot = { files: [{ path: 'smoke-input.json', content: inputFile.toString('base64'), hash: hash(inputFile) }],
    hash: hash(JSON.stringify([['smoke-input.json', hash(inputFile), false]])) };
  const start = { type: 'start', protocol: 1, requestId: task.requestId, agent: options.agent, timeoutMs: task.timeoutMs, attempt: 1,
    ...(task.model ? { model: task.model } : {}),
    snapshot, ...(options.agent === 'codex' ? { env: { [SUBSCRIPTION_FLAG]: '1' } } : {}),
    prompt: [task.modelPrompt, '', 'Read smoke-input.json. Calculate 37 + 58 yourself.',
      `Write only ${OUTPUT_NAME}, as a JSON object with requestId, nonce copied exactly from smoke-input.json, sum, and a short message.`,
      'Do not modify smoke-input.json. Do not invoke another model or CLI, install dependencies, run builds, commit, push, or read credentials.'].join('\n') };
  const oldPath = process.env.PATH;
  let timer;
  try {
    // No await between this durable reservation and invoking the helper.
    ledger = { ...ledger, state: 'invocation-started', modelInvocations: 1 };
    saveJson(ledgerPath, ledger);
    if (auth.pathPrefix) process.env.PATH = `${auth.pathPrefix}${path.delimiter}${oldPath ?? ''}`;
    timer = setTimeout(cancel, dependencies.outerTimeoutMs ?? 105_000);
    const pending = pipeline.runRemoteAgentStdio({ input, output, workspaceRoot });
    input.write(`${JSON.stringify(start)}\n`); // EOF before terminal is cancellation.
    const helperExit = await pending;
    if (protocolFailure) throw protocolFailure;
    if (cancelled || transportFailure || helperExit !== 0) throw new SmokeError('model-invocation-failed-or-cancelled');
    const modelOutput = validateOutput(terminal, task, snapshot.hash);
    finalize({ requestId: task.requestId, nonce: task.nonce, ok: true, modelInvocations: 1,
      output: modelOutput,
      ...(terminal.result.usage ? { usage: terminal.result.usage } : {}) }, frames);
  } catch (error) {
    finalize({ requestId: task.requestId, nonce: task.nonce, ok: false, modelInvocations: 1,
      reason: error instanceof SmokeError ? error.code : 'model-invocation-failed',
      ...(terminal?.result?.cleanupPending ? { cleanupPending: true } : {}),
      ...(terminal?.result?.usage ? { usage: terminal.result.usage } : {}) }, frames);
  } finally {
    if (timer) clearTimeout(timer);
    for (const [signal, handler] of signalHandlers) process.removeListener(signal, handler);
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    if (!input.writableEnded) input.end();
  }
  await sendQueue;
  return deliver(ledger);
}
function parseArgs(argv) {
  const result = {};
  const names = ['runner', 'client', 'config', 'request-file', 'agent', 'request-sha256', 'client-sha256', 'auth-category', 'ledger-dir'];
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index]?.slice(2), value = argv[index + 1];
    if (!argv[index]?.startsWith('--') || !names.includes(key) || !value || value.startsWith('--') || key in result) throw new SmokeError('invalid-command-options');
    result[key] = value;
  }
  for (const required of ['runner', 'client', 'config', 'request-file', 'request-sha256', 'client-sha256']) if (!result[required]) throw new SmokeError('missing-command-options');
  return { runner: result.runner, client: result.client, config: result.config, requestFile: result['request-file'], agent: result.agent,
    requestSha256: result['request-sha256'], clientSha256: result['client-sha256'], authCategory: result['auth-category'], ledgerDir: result['ledger-dir'] };
}
async function main(argv) {
  const result = await runRemoteModelSmoke(parseArgs(argv));
  console.log(JSON.stringify({ requestId: result.requestId, ok: result.ok, modelInvocations: result.modelInvocations,
    ...(result.reason ? { reason: result.reason } : {}), ...(result.artifact ? { artifact: result.artifact } : {}) }));
  return result.exitCode;
}
if (require.main === module) main(process.argv.slice(2)).then(code => { process.exitCode = code; }).catch(error => {
  console.error(JSON.stringify({ ok: false, reason: error instanceof SmokeError ? error.code : 'smoke-entry-failed' })); process.exitCode = 1;
});
module.exports = { runRemoteModelSmoke, validateTask, validateOutput, preflight, subscriptionCapability, findWindowsCodex, parseArgs, main };
