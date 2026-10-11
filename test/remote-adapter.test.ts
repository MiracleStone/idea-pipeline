import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AgentProgressEvent, AgentRunInput } from '../src/agentAdapter';
import { configuredCliAgents } from '../src/adapters/cliAgent';
import { getLocalAgent } from '../src/adapters/local';
import { getAgent } from '../src/cli/run';
import { createRemoteAgentAdapter, remoteLaunchCommand, type RemoteAgentTarget } from '../src/remote/remoteAdapter';
import { parseRemoteAgentConfiguration, routeAgent } from '../src/remote/routing';
import { createAgentWorkflowPlanner } from '../src/workflowPlanner';

const fixture = path.resolve(__dirname, 'fixtures', 'remote-agent.fixture.ts');
const register = path.resolve(__dirname, 'fixtures', 'register-typescript.cjs');

function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-remote-client-'));
  const source = path.join(root, 'local');
  const remote = path.join(root, 'remote');
  fs.mkdirSync(source); fs.mkdirSync(remote);
  fs.writeFileSync(path.join(source, 'source.txt'), 'local input');
  fs.writeFileSync(path.join(source, 'deleted.txt'), 'delete me');
  return { root, source, remote, dispose: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function target(remote: string, mode = 'edit'): RemoteAgentTarget {
  return { type: 'command', command: process.execPath, args: ['--require', register, fixture, mode, remote], cancelGraceMs: 2_000 };
}

function input(repoRoot: string, extras: Partial<AgentRunInput> = {}): AgentRunInput {
  return { prompt: 'make the requested edit', repoRoot, timeoutMs: 15_000, attempt: 1, stage: 'dispatch', log: () => {}, ...extras };
}

test('SSH launcher is fixed, noninteractive and strict about host identity; task data is absent from argv', () => {
  const launcher = remoteLaunchCommand({ type: 'ssh', host: 'token-box', remoteCommand: 'node /opt/nomi/bin/idea-pipeline.cjs remote-agent --stdio --workspace-root /srv/stages' });
  assert.deepEqual(launcher.args.slice(0, 7), ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=15']);
  assert.equal(launcher.args[7], 'token-box');
  assert.throws(() => remoteLaunchCommand({ type: 'ssh', host: '-ProxyCommand=bad', remoteCommand: 'node helper' }), /Invalid SSH/);
});

test('one-shot remote subprocess returns live progress before completion and applies verified binary/create/delete edits', async () => {
  const fixtureWorkspace = workspace();
  try {
    const events: AgentProgressEvent[] = [];
    const logs: string[] = [];
    let resolved = false;
    const adapter = createRemoteAgentAdapter({ agent: 'codex', targetName: 'tokens', target: target(fixtureWorkspace.remote) });
    const result = await adapter.run(input(fixtureWorkspace.source, {
      onProgress: (event) => {
        assert.equal(resolved, false);
        events.push(event);
        if (event.state === 'running') assert.equal(fs.readFileSync(path.join(fixtureWorkspace.source, 'source.txt'), 'utf8'), 'local input');
      }, log: (line) => logs.push(line),
    }));
    resolved = true;
    assert.equal(result.ok, true, result.summary);
    assert.ok(events.some((event) => event.state === 'running' && event.message.includes('inspecting')));
    assert.ok(events.some((event) => event.state === 'applying'));
    assert.equal(events.at(-1)?.state, 'completed');
    assert.ok(logs.some((line) => line.includes('remote agent inspecting input')));
    assert.equal(fs.readFileSync(path.join(fixtureWorkspace.source, 'source.txt'), 'utf8'), 'local input\nremote edit');
    assert.deepEqual(fs.readFileSync(path.join(fixtureWorkspace.source, 'new.bin')), Buffer.from([0, 255, 12]));
    assert.equal(fs.existsSync(path.join(fixtureWorkspace.source, 'deleted.txt')), false);
    assert.ok(fs.existsSync(path.join(fixtureWorkspace.source, '.commit-summary.md')));
    assert.equal(result.usage?.inputTokens, 12);
    assert.deepEqual(fs.readdirSync(fixtureWorkspace.remote), []);
  } finally { fixtureWorkspace.dispose(); }
});

test('local changes during a remote call reject the whole result and preserve returned edits for review', async () => {
  const fixtureWorkspace = workspace();
  try {
    let changed = false;
    const adapter = createRemoteAgentAdapter({ agent: 'codex', targetName: 'tokens', target: target(fixtureWorkspace.remote) });
    const result = await adapter.run(input(fixtureWorkspace.source, { onProgress: (event) => {
      if (!changed && event.state === 'running') {
        changed = true;
        fs.writeFileSync(path.join(fixtureWorkspace.source, 'source.txt'), 'new local work');
      }
    } }));
    assert.equal(result.ok, false);
    assert.match(result.summary, /application rejected/);
    assert.equal(fs.readFileSync(path.join(fixtureWorkspace.source, 'source.txt'), 'utf8'), 'new local work');
    assert.equal(fs.existsSync(path.join(fixtureWorkspace.source, 'new.bin')), false);
    assert.equal(fs.existsSync(path.join(fixtureWorkspace.source, 'deleted.txt')), true);
    assert.ok(result.artifactPath && fs.existsSync(result.artifactPath));
  } finally { fixtureWorkspace.dispose(); }
});

test('unconfirmed remote termination is reported and retains the remote workspace', async () => {
  const fixtureWorkspace = workspace();
  try {
    const result = await createRemoteAgentAdapter({ agent: 'codex', targetName: 'tokens', target: target(fixtureWorkspace.remote, 'uncertain') }).run(input(fixtureWorkspace.source));
    assert.equal(result.ok, false);
    assert.equal(result.cleanupPending, true);
    assert.match(result.summary, /termination is unconfirmed/);
    assert.equal(fs.readdirSync(fixtureWorkspace.remote).length, 1);
    assert.equal(fs.readFileSync(path.join(fixtureWorkspace.source, 'source.txt'), 'utf8'), 'local input');
  } finally { fixtureWorkspace.dispose(); }
});

test('remote stage failure preserves its edits separately and never applies partial output locally', async () => {
  const fixtureWorkspace = workspace();
  try {
    const adapter = createRemoteAgentAdapter({ agent: 'codex', targetName: 'tokens', target: target(fixtureWorkspace.remote, 'fail') });
    const result = await adapter.run(input(fixtureWorkspace.source));
    assert.equal(result.ok, false);
    assert.ok(result.artifactPath);
    assert.equal(fs.readFileSync(path.join(fixtureWorkspace.source, 'source.txt'), 'utf8'), 'local input');
  } finally { fixtureWorkspace.dispose(); }
});

for (const mode of ['disconnect', 'corrupt']) test(`remote ${mode} never applies a result`, async () => {
  const fixtureWorkspace = workspace();
  try {
    const result = await createRemoteAgentAdapter({ agent: 'codex', targetName: 'tokens', target: target(fixtureWorkspace.remote, mode) }).run(input(fixtureWorkspace.source));
    assert.equal(result.ok, false);
    if (mode === 'disconnect') assert.equal(result.cleanupPending, true);
    assert.equal(fs.readFileSync(path.join(fixtureWorkspace.source, 'source.txt'), 'utf8'), 'local input');
  } finally { fixtureWorkspace.dispose(); }
});

test('caller cancellation is transmitted to the remote stage and leaves local files intact', async () => {
  const fixtureWorkspace = workspace();
  try {
    const controller = new AbortController();
    const result = await createRemoteAgentAdapter({ agent: 'codex', targetName: 'tokens', target: target(fixtureWorkspace.remote, 'hold') }).run(input(fixtureWorkspace.source, {
      signal: controller.signal, onProgress: (event) => { if (event.state === 'running') controller.abort(); },
    }));
    assert.equal(result.ok, false);
    assert.match(result.summary, /cancel/);
    assert.equal(fs.readFileSync(path.join(fixtureWorkspace.source, 'source.txt'), 'utf8'), 'local input');
    assert.deepEqual(fs.readdirSync(fixtureWorkspace.remote), []);
  } finally { fixtureWorkspace.dispose(); }
});

test('timeout cancels a running remote stage without using the local agent', async () => {
  const fixtureWorkspace = workspace();
  try {
    const result = await createRemoteAgentAdapter({ agent: 'codex', targetName: 'tokens', target: target(fixtureWorkspace.remote, 'hold') }).run(input(fixtureWorkspace.source, { timeoutMs: 1_500 }));
    assert.equal(result.ok, false);
    assert.match(result.summary, /timeout/);
  } finally { fixtureWorkspace.dispose(); }
});

test('remote planning transfers request.json and returns proposal.json to the local isolated planner directory', async () => {
  const fixtureWorkspace = workspace();
  try {
    const adapter = createRemoteAgentAdapter({ agent: 'codex', targetName: 'tokens', target: target(fixtureWorkspace.remote, 'planning') });
    const planner = createAgentWorkflowPlanner({ adapter, directory: fixtureWorkspace.source, timeoutMs: 15_000 });
    const proposal = await planner.plan({ task: 'plan remotely', input: {}, constraints: [], policy: { allowedEffects: [] },
      capabilities: [], workflows: [], diagnostics: [], previousYaml: 'name: remote-proposal' });
    assert.equal(proposal.yaml, 'name: remote-proposal');
    assert.equal(proposal.rationale, 'remote planning');
  } finally { fixtureWorkspace.dispose(); }
});

test('routing is stage-specific, defaults local and never silently falls back after remote failure', async () => {
  const fixtureWorkspace = workspace();
  try {
    let localCalls = 0;
    const local = { id: 'codex' as const, async run() { localCalls++; return { ok: true, exitCode: 0, durationMs: 0, summary: 'local' }; } };
    const config = parseRemoteAgentConfiguration({ targets: { tokens: target(fixtureWorkspace.remote, 'disconnect') }, stages: { dispatch: 'tokens' } });
    const routed = routeAgent(local, config);
    assert.equal((await routed.run(input(fixtureWorkspace.source, { stage: 'refine' }))).summary, 'local');
    assert.equal((await routed.run(input(fixtureWorkspace.source))).ok, false);
    assert.equal(localCalls, 1);
    const mock = { ...local, id: 'mock' as const };
    assert.equal(routeAgent(mock, config), mock);
    assert.throws(() => parseRemoteAgentConfiguration({ targets: {}, stages: { dispatch: 'missing' } }), /Unknown stage or target/);
  } finally { fixtureWorkspace.dispose(); }
});

test('getAgent routes a remote-only custom ID and model without requiring a local CLI profile', async () => {
  const fixtureWorkspace = workspace();
  const previousRemote = process.env.NOMI_IDEA_PIPELINE_REMOTE_CONFIG;
  const previousProfiles = process.env.NOMI_IDEA_PIPELINE_CLI_AGENTS;
  const agent = 'remote-only-custom', model = 'remote-provider/custom-model';
  try {
    delete process.env.NOMI_IDEA_PIPELINE_CLI_AGENTS;
    assert.deepEqual(configuredCliAgents(), {});
    assert.throws(() => getLocalAgent(agent), /not registered on this execution host/);
    const remoteFixture = path.resolve(__dirname, 'fixtures', 'remote-only-agent.fixture.ts');
    process.env.NOMI_IDEA_PIPELINE_REMOTE_CONFIG = JSON.stringify({ targets: {
      remoteOnly: { type: 'command', command: process.execPath,
        args: ['--require', register, remoteFixture, fixtureWorkspace.remote], cancelGraceMs: 2_000 },
    }, stages: { dispatch: 'remoteOnly' } });
    const routed = getAgent(agent);
    assert.equal(routed.id, agent);
    const result = await routed.run(input(fixtureWorkspace.source, { model }));
    assert.equal(result.ok, true, result.summary);
    const received = JSON.parse(fs.readFileSync(path.join(fixtureWorkspace.source, 'remote-request.json'), 'utf8'));
    assert.deepEqual(received, { protocol: 1, agent, model, stage: 'dispatch', isolatedWorkspace: true,
      receivedSource: 'local input', receivedDeleted: 'delete me' });
    assert.equal(fs.readFileSync(path.join(fixtureWorkspace.source, 'source.txt'), 'utf8'), 'local input\nremote-only edit');
    assert.deepEqual(configuredCliAgents(), {});
    assert.throws(() => getLocalAgent(agent), /not registered on this execution host/);
    assert.deepEqual(fs.readdirSync(fixtureWorkspace.remote), []);
  } finally {
    if (previousRemote === undefined) delete process.env.NOMI_IDEA_PIPELINE_REMOTE_CONFIG;
    else process.env.NOMI_IDEA_PIPELINE_REMOTE_CONFIG = previousRemote;
    if (previousProfiles === undefined) delete process.env.NOMI_IDEA_PIPELINE_CLI_AGENTS;
    else process.env.NOMI_IDEA_PIPELINE_CLI_AGENTS = previousProfiles;
    fixtureWorkspace.dispose();
  }
});
