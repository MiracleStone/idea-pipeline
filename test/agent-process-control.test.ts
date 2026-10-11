import assert from 'node:assert/strict';
import childProcess, { type SpawnOptions } from 'node:child_process';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';

import type { AgentAdapter, AgentRunInput } from '../src/agentAdapter';
import { codexAdapter } from '../src/adapters/codex';
import { copilotAdapter } from '../src/adapters/copilot';
import { opencodeAdapter } from '../src/adapters/opencode';
import { agentProcessSpawnOptions, controlAgentProcess } from '../src/adapters/processControl';

const nativeSpawn = childProcess.spawn;
const nativeExecFileSync = childProcess.execFileSync;
const adapters = [codexAdapter, copilotAdapter, opencodeAdapter];
const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-fake-cli-bin-'));
// Resolution sees installed entries, but every CLI spawn below is intercepted.
for (const id of ['codex', 'copilot', 'opencode']) fs.writeFileSync(path.join(fakeBin, `${id}.exe`), 'offline fixture marker');
process.once('exit', () => { fs.rmSync(fakeBin, { recursive: true, force: true }); });

function input(overrides: Partial<AgentRunInput> = {}): AgentRunInput {
  return { repoRoot: process.cwd(), prompt: 'fixture prompt', attempt: 1, timeoutMs: 0, log: () => {},
    env: { PATH: fakeBin }, ...overrides };
}

function interceptCLI(t: TestContext, script: string, onChild?: (child: childProcess.ChildProcess) => void): void {
  t.mock.method(childProcess, 'spawn', (_command: string, _args: readonly string[], options: SpawnOptions) => {
    const child = nativeSpawn(process.execPath, ['-e', script], { ...options, shell: false });
    onChild?.(child);
    return child;
  });
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

async function eventually(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(predicate(), 'fixture processes did not exit');
}

function fixtureScript(adapter: AgentAdapter): string {
  // These ordinary descendants inherit the root's process group and pipes.
  // POSIX ignores TERM to prove escalation; Windows exercises taskkill /T.
  const lifetime = `process.on('SIGTERM', () => {}); setTimeout(() => process.exit(0), 15000); setInterval(() => {}, 1000);`;
  const leaf = `console.log('fixture ' + JSON.stringify({ fixturePid: process.pid })); ${lifetime}`;
  const branch = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(leaf)}], { stdio: ['ignore', 'inherit', 'inherit'] }); console.log('fixture ' + JSON.stringify({ fixturePid: process.pid })); ${lifetime}`;
  const terminalEvent = adapter.id === 'codex'
    ? { type: 'turn.completed', usage: { input_tokens: 2, output_tokens: 1 } }
    : { type: 'step_finish', part: { reason: 'stop' } };
  return `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(branch)}], { stdio: ['ignore', 'inherit', 'inherit'] }); console.log('fixture ' + JSON.stringify({ fixturePid: process.pid })); console.log(${JSON.stringify(JSON.stringify(terminalEvent))}); process.stdin.resume(); ${lifetime}`;
}

function cleanupFixture(pids: number[]): void {
  // Only PIDs captured from this short-lived fixture are eligible for cleanup.
  for (const pid of pids) {
    if (!alive(pid)) continue;
    try {
      if (process.platform === 'win32') {
        nativeExecFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 3000 });
      } else process.kill(pid, 'SIGKILL');
    } catch { /* The fixture may have exited between the probe and termination. */ }
  }
}

describe('agent process ownership', () => {
  it('spawns an owned POSIX process group and hides Windows CLI windows', () => {
    assert.deepEqual(agentProcessSpawnOptions(), { detached: process.platform !== 'win32', windowsHide: true });
  });

  for (const adapter of adapters) {
    it(`${adapter.id} does not spawn after a pre-aborted signal`, async (t) => {
      let spawned = false;
      t.mock.method(childProcess, 'spawn', () => { spawned = true; throw new Error('must not spawn'); });
      const controller = new AbortController();
      controller.abort();
      const result = await adapter.run(input({ signal: controller.signal }));
      assert.equal(spawned, false);
      assert.equal(result.ok, false);
      assert.match(result.summary, /cancelled before spawn/);
    });

    it(`${adapter.id} cannot report success when timeout is followed by exit code 0`, async (t) => {
      const child = new childProcess.ChildProcess();
      Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
      t.mock.method(childProcess, 'spawn', () => {
        setImmediate(() => child.stdout?.emit('data', Buffer.from('{"type":"turn.completed"}\n')));
        return child;
      });
      const result = await adapter.run(input({ timeoutMs: 20, log: (line) => {
        if (line.includes('timeout after')) setImmediate(() => child.emit('close', 0, null));
      } }));
      assert.equal(result.exitCode, 0);
      assert.equal(result.ok, false);
      assert.match(result.summary, /timeout/);
      assert.equal(result.cleanupPending, undefined);
    });

    for (const reason of ['cancelled', 'timeout'] as const) {
      it(`${adapter.id} waits for its Node parent and descendants to close on ${reason}`, { timeout: 15000 }, async (t) => {
        const pids: number[] = [];
        const controller = new AbortController();
        let root: childProcess.ChildProcess | undefined;
        let sawClose = false;
        const sentinel = nativeSpawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 15000);'], { stdio: 'ignore', windowsHide: true });
        interceptCLI(t, fixtureScript(adapter), (child) => {
          root = child;
          child.once('close', () => { sawClose = true; });
        });
        try {
          const result = await adapter.run(input({
            signal: controller.signal,
            timeoutMs: reason === 'timeout' ? 1500 : 0,
            log: (line) => {
              const match = /"fixturePid":(\d+)/.exec(line);
              if (match) {
                pids.push(Number(match[1]));
                if (pids.length === 3 && reason === 'cancelled') controller.abort();
              }
            },
          }));
          assert.equal(pids.length, 3, 'all fixture descendants must have started before cancellation');
          assert.equal(sawClose, true, 'adapter returned before child close');
          assert.equal(result.ok, false);
          assert.match(result.summary, reason === 'timeout' ? /timeout/ : /cancelled/);
          await eventually(() => pids.every((pid) => !alive(pid)));
          assert.ok(sentinel.pid && alive(sentinel.pid), 'another process using the same executable must survive');
        } finally {
          controller.abort();
          cleanupFixture([...(root?.pid ? [root.pid] : []), ...pids, ...(sentinel.pid ? [sentinel.pid] : [])]);
        }
      });
    }
  }

  it('reports unconfirmed termination when no close arrives within the bounded window', async () => {
    const child = new childProcess.ChildProcess();
    const exit = await controlAgentProcess(child, { timeoutMs: 1, forceWaitMs: 10, onStop: () => {} }).closed;
    assert.equal(exit.stopReason, 'timeout');
    assert.equal(exit.exitCode, null);
    assert.match(exit.terminationError?.message ?? '', /close was not observed/);
  });

  it('Windows denied tree termination stops the owned root but still reports cleanup pending', { skip: process.platform !== 'win32' }, async (t) => {
    const child = nativeSpawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 15000)'], { stdio: 'ignore', windowsHide: true });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
    t.mock.method(childProcess, 'execFile', (...args: unknown[]) => {
      const callback = args.at(-1) as (error: Error) => void;
      queueMicrotask(() => callback(new Error('tree termination access denied')));
    });
    const exit = await controlAgentProcess(child, { timeoutMs: 10, graceMs: 10, forceWaitMs: 1000, onStop: () => {} }).closed;
    assert.equal(exit.stopReason, 'timeout');
    assert.equal(child.signalCode, 'SIGKILL');
    assert.match(exit.terminationError?.message ?? '', /access denied/);
  });

  it('Codex returns only usage fields actually reported by turn.completed', async (t) => {
    interceptCLI(t, `process.stdin.resume(); process.stdin.once('end', () => { console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 7, output_tokens: 3, cached_input_tokens: 0 } })); });`);
    const result = await codexAdapter.run(input());
    assert.equal(result.ok, true);
    assert.deepEqual(result.usage, { inputTokens: 7, outputTokens: 3, cachedInputTokens: 0 });
  });

  it('Codex omits usage when the CLI reports none', async (t) => {
    interceptCLI(t, `process.stdin.resume(); process.stdin.once('end', () => { console.log(JSON.stringify({ type: 'turn.completed' })); });`);
    const result = await codexAdapter.run(input());
    assert.equal(result.ok, true);
    assert.equal(result.usage, undefined);
  });

  it('OpenCode aggregates reported step usage without filling absent fields', async (t) => {
    interceptCLI(t, `process.stdin.resume(); process.stdin.once('end', () => { console.log(JSON.stringify({ type: 'step_finish', part: { reason: 'tool-calls', tokens: { input: 4, output: 2 } } })); console.log(JSON.stringify({ type: 'step_finish', part: { reason: 'stop', tokens: { input: 5, output: 1 } } })); });`);
    const result = await opencodeAdapter.run(input());
    assert.equal(result.ok, true);
    assert.deepEqual(result.usage, { inputTokens: 9, outputTokens: 3 });
  });

  it('OpenCode cannot report success for empty output or an unfinished tool step', async t => {
    for (const events of [[], [{ type: 'step_finish', part: { reason: 'tool-calls' } }]]) {
      interceptCLI(t, `process.stdin.resume(); process.stdin.once('end', () => { for (const event of ${JSON.stringify(events)}) console.log(JSON.stringify(event)); });`);
      const result = await opencodeAdapter.run(input());
      assert.equal(result.exitCode, 0);
      assert.equal(result.ok, false);
      assert.match(result.summary, /missing successful terminal step/);
      t.mock.restoreAll();
    }
  });
});
