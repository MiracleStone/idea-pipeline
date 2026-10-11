import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';

import type { AgentRunInput } from '../src/agentAdapter';
import { configuredCommandAliases, runWorkspaceCommand, validateCommandInvocation, validateHostCommandAliases } from '../src/remote/command';

function workspace(t: TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-workspace-command-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function input(root: string, extras: Partial<AgentRunInput> = {}): AgentRunInput {
  return { repoRoot: root, prompt: 'this prompt must never be interpolated', model: 'no implicit model selection',
    timeoutMs: 5000, attempt: 1, log: () => {}, ...extras };
}
const node = (script: string, args: string[] = [], stdin?: string) => ({ command: process.execPath,
  args: ['-e', script, '--', ...args], ...(stdin !== undefined ? { stdin } : {}) });

test('command validator copies explicit argv, permits literal newlines/stdin NUL, and rejects extensions', () => {
  const original = { command: 'custom-cli', args: ['line\n雪', '"quotes" $HOME & echo nothing'], stdin: 'literal\0data\n' };
  const normalized = validateCommandInvocation(original);
  original.args[0] = 'changed';
  assert.equal(normalized.args[0], 'line\n雪'); assert.equal(normalized.stdin, 'literal\0data\n');
  for (const invalid of [{ command: 'tool' }, { command: 'tool', args: ['bad\0arg'] }, { command: 'tool\nnext', args: [] },
    { command: 'tool', args: [], shell: true }, { command: 'tool', args: [], agent: 'codex' }]) {
    assert.throws(() => validateCommandInvocation(invalid));
  }
});

test('real Node command receives literal stdin/argv and isolated cwd without prompt or model injection', async t => {
  const root = workspace(t), logs: string[] = [];
  const stdin = 'literal "quotes"\n雪\0 $HOME & never a shell';
  const args = ['line\n雪', '"quotes" $HOME & never a shell', '--model-is-only-an-explicit-argument'];
  const script = "let data='';process.stdin.setEncoding('utf8');process.stdin.on('data',part=>data+=part);process.stdin.on('end',()=>{const output={stdin:data,args:process.argv.slice(1),cwd:process.cwd(),env:process.env.NOMI_COMMAND_FIXTURE};require('node:fs').writeFileSync('receipt.json',JSON.stringify(output));process.stdout.write(JSON.stringify(output)+'\\n');process.stderr.write('diagnostic 雪\\n');});";
  const result = await runWorkspaceCommand(node(script, args, stdin), input(root, { log: line => logs.push(line), env: { NOMI_COMMAND_FIXTURE: 'host behavior' } }));
  assert.equal(result.ok, true, result.summary); assert.equal(result.exitCode, 0);
  const expected = { stdin, args, cwd: root, env: 'host behavior' };
  assert.deepEqual(JSON.parse(result.stdout), expected);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'receipt.json'), 'utf8')), expected);
  assert.equal(result.stderr, 'diagnostic 雪\n'); assert.equal(result.usage, undefined);
  assert(logs.some(line => line.startsWith('[command/stdout]'))); assert(logs.some(line => line.includes('[command/stderr] diagnostic 雪')));
});

test('stdout/stderr preserve split UTF-8, Unicode separators and final lines without LF', async t => {
  const script = "const bytes=Buffer.from('雪😀\\u2028paragraph\\u2029last');process.stdout.write(bytes.subarray(0,1));setTimeout(()=>{process.stdout.write(bytes.subarray(1,4));setTimeout(()=>{process.stdout.write(bytes.subarray(4));process.stderr.write('last diagnostic');},5);},5);";
  const result = await runWorkspaceCommand(node(script), input(workspace(t)));
  assert.equal(result.ok, true, result.summary); assert.equal(result.stdout, '雪😀\u2028paragraph\u2029last');
  assert.equal(result.stderr, 'last diagnostic');
});

test('nonzero exit and unavailable executable return failed results without fabricated usage', async t => {
  const root = workspace(t);
  const failed = await runWorkspaceCommand(node("process.stdout.write('partial evidence');process.stderr.write('why it failed');process.exitCode=7;"), input(root));
  assert.equal(failed.ok, false); assert.equal(failed.exitCode, 7); assert.equal(failed.stdout, 'partial evidence');
  assert.equal(failed.stderr, 'why it failed'); assert.equal(failed.usage, undefined);
  const missing = await runWorkspaceCommand({ command: path.join(root, 'uninstalled-command.exe'), args: [] }, input(root));
  assert.equal(missing.ok, false); assert.equal(missing.exitCode, null); assert.equal(missing.stdout, '');
});

test('host aliases are neutral installed launch configuration and are not workflow model selection', async t => {
  const root = workspace(t);
  const aliases = { 'portable-tool': { command: process.execPath, prefixArgs: ['-e', "console.log(process.argv.slice(1).join('|'));", '--'] } };
  const result = await runWorkspaceCommand({ command: 'portable-tool', args: ['literal\nargs', '--arbitrary-cli-flag'] }, input(root), { aliases });
  assert.equal(result.ok, true, result.summary); assert.equal(result.stdout, 'literal\nargs|--arbitrary-cli-flag\n');
  const previous = process.env.NOMI_REMOTE_COMMAND_ALIASES;
  try {
    process.env.NOMI_REMOTE_COMMAND_ALIASES = JSON.stringify(aliases);
    assert.deepEqual(configuredCommandAliases(), aliases);
    const configured = await runWorkspaceCommand({ command: 'portable-tool', args: ['host-config'] }, input(root, { env: { NOMI_REMOTE_COMMAND_ALIASES: 'untrusted child-only override' } }));
    assert.equal(configured.ok, true, configured.summary); assert.equal(configured.stdout, 'host-config\n');
  } finally {
    if (previous === undefined) delete process.env.NOMI_REMOTE_COMMAND_ALIASES; else process.env.NOMI_REMOTE_COMMAND_ALIASES = previous;
  }
  assert.throws(() => validateHostCommandAliases({ custom: { command: 'node', npmPackages: ['../../bad'] } }));
  assert.throws(() => validateHostCommandAliases({ custom: { command: 'node', model: 'implicit backend' } }));
});

test('Windows npm aliases execute the installed neutral package bin without a cmd shell', {
  skip: process.platform !== 'win32',
}, async t => {
  const root = workspace(t), binRoot = path.join(root, 'installed-cli');
  const packageRoot = path.join(binRoot, 'node_modules', '@fixture', 'suite');
  fs.mkdirSync(packageRoot, { recursive: true });
  fs.writeFileSync(path.join(binRoot, 'fixture-tool.cmd'), '@echo shell-was-used>shell-marker.txt\r\n');
  fs.writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({
    name: '@fixture/suite', bin: { 'fixture-tool': 'tool.cjs' },
  }));
  fs.writeFileSync(path.join(packageRoot, 'tool.cjs'),
    "let stdin='';process.stdin.setEncoding('utf8');process.stdin.on('data',part=>stdin+=part);process.stdin.on('end',()=>process.stdout.write(JSON.stringify({args:process.argv.slice(2),stdin})));"
  );
  const aliases = { 'portable-tool': { command: 'fixture-tool', npmPackages: ['@fixture/suite'], prefixArgs: ['host-fixed'] } };
  const args = ['literal\n雪', '"quotes" $HOME & no shell'], stdin = '输入\0\n';
  const result = await runWorkspaceCommand({ command: 'portable-tool', args, stdin },
    input(root, { env: { PATH: binRoot } }), { aliases });
  assert.equal(result.ok, true, result.summary);
  assert.deepEqual(JSON.parse(result.stdout), { args: ['host-fixed', ...args], stdin });
  assert.equal(fs.existsSync(path.join(root, 'shell-marker.txt')), false);
  const unconfigured = await runWorkspaceCommand({ command: 'fixture-tool', args: [] },
    input(root, { env: { PATH: binRoot } }), { aliases: {} });
  assert.equal(unconfigured.ok, false); assert.match(unconfigured.summary, /shell-free Windows entrypoint/);
  assert.equal(fs.existsSync(path.join(root, 'shell-marker.txt')), false);
  fs.writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({
    name: '@fixture/suite', bin: { 'fixture-tool': '../outside.cjs' },
  }));
  fs.writeFileSync(path.join(packageRoot, '..', 'outside.cjs'), "throw new Error('outside package must not execute');");
  const escaped = await runWorkspaceCommand({ command: 'portable-tool', args: [] },
    input(root, { env: { PATH: binRoot } }), { aliases });
  assert.equal(escaped.ok, false); assert.match(escaped.summary, /shell-free Windows entrypoint/);
});

test('shared output budget kills a real command and returns bounded complete UTF-8 evidence', async t => {
  const root = workspace(t), logs: string[] = [];
  const script = "process.stdout.write('ok\\n');process.stderr.write('雪'.repeat(5000));setInterval(()=>{},1000);";
  const result = await runWorkspaceCommand(node(script), input(root, { log: line => logs.push(line) }), { maxOutputBytes: 101, maxLogLineBytes: 16 });
  assert.equal(result.ok, false); assert.match(result.summary, /output exceeds|termination/);
  assert(Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) <= 101);
  assert.equal(`${result.stdout}${result.stderr}`.includes('\uFFFD'), false);
  for (const line of logs.filter(line => line.startsWith('[command/std'))) assert(Buffer.byteLength(line.slice(line.indexOf('] ') + 2)) <= 16);
});

test('a pre-aborted command never spawns and an absent stdin never substitutes input.prompt', async t => {
  const root = workspace(t), controller = new AbortController(); controller.abort();
  const spawn = t.mock.method(childProcess, 'spawn', () => { throw new Error('must not spawn'); });
  const result = await runWorkspaceCommand(node("throw new Error('not executed')"), input(root, { signal: controller.signal }));
  assert.equal(result.ok, false); assert.match(result.summary, /cancelled before spawn/); assert.equal(spawn.mock.callCount(), 0);
  spawn.mock.restore();
  const empty = await runWorkspaceCommand(node("let text='';process.stdin.on('data',part=>text+=part);process.stdin.on('end',()=>process.stdout.write(JSON.stringify(text)));"), input(root));
  assert.equal(empty.ok, true, empty.summary); assert.equal(empty.stdout, '""');
});

test('stdout stream errors and an observer failure cannot turn exit 0 into success', async t => {
  for (const error of ['stdout', 'observer'] as const) {
    const child = new childProcess.ChildProcess() as childProcess.ChildProcess & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough };
    Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    const mockedSpawn = t.mock.method(childProcess, 'spawn', () => {
      setImmediate(() => {
        if (error === 'stdout') child.stdout.emit('error', new Error('broken pipe'));
        else child.stdout.write('trigger observer\n');
        child.emit('close', 0, null);
      });
      return child;
    });
    const result = await runWorkspaceCommand(node('not executed'), input(workspace(t), {
      log: () => { if (error === 'observer') throw new Error('observer broke'); },
    }));
    assert.equal(result.ok, false); assert.match(result.summary, error === 'stdout' ? /stdout stream failed/ : /observer failed/);
    mockedSpawn.mock.restore();
  }
});

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}
async function eventuallyStopped(pids: number[]): Promise<void> {
  for (let attempt = 0; attempt < 50 && pids.some(alive); attempt++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(pids.some(alive), false, 'owned fixture process tree is still alive');
}
function cleanupFixture(pids: number[]): void {
  for (const pid of pids) {
    if (!alive(pid)) continue;
    try {
      if (process.platform === 'win32') childProcess.execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 3000 });
      else process.kill(pid, 'SIGKILL');
    } catch { /* Only owned short-lived fixture PIDs are considered. */ }
  }
}
for (const reason of ['cancelled', 'timeout'] as const) {
  test(`real command ${reason} waits for its root and descendants; unrelated process survives`, { timeout: 15_000 }, async t => {
    const root = workspace(t), pids: number[] = [], controller = new AbortController();
    const sentinel = childProcess.spawn(process.execPath, ['-e', 'setTimeout(()=>process.exit(0),15000);'], { windowsHide: true, stdio: 'ignore' });
    const lifetime = "process.on('SIGTERM',()=>{});setTimeout(()=>process.exit(0),15000);setInterval(()=>{},1000);";
    const leaf = `console.log('owned-pid='+process.pid);${lifetime}`;
    const branch = `require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(leaf)}],{stdio:['ignore','inherit','inherit']});console.log('owned-pid='+process.pid);${lifetime}`;
    const script = `require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(branch)}],{stdio:['ignore','inherit','inherit']});console.log('owned-pid='+process.pid);${lifetime}`;
    try {
      const result = await runWorkspaceCommand(node(script), input(root, { timeoutMs: reason === 'timeout' ? 1500 : 0, signal: controller.signal,
        log: line => {
          const pid = /owned-pid=(\d+)/.exec(line)?.[1];
          if (pid) { pids.push(Number(pid)); if (pids.length === 3 && reason === 'cancelled') controller.abort(); }
        } }));
      assert.equal(pids.length, 3); assert.equal(result.ok, false); assert.equal(result.cleanupPending, undefined, result.summary);
      assert.match(result.summary, reason === 'timeout' ? /timeout/ : /cancelled/);
      await eventuallyStopped(pids); assert(sentinel.pid && alive(sentinel.pid));
    } finally { controller.abort(); cleanupFixture([...pids, ...(sentinel.pid ? [sentinel.pid] : [])]); }
  });
}
