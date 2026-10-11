import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { FileWorkflowStore } from '@nomi-ai/workflow/node';

import { createFleetCommandRouter, fetchFleetTargets, fleetTargetKey, runLocalIsolatedCommand, type FleetCommandTarget } from '../src/remote/fleetRouting';
import type { RemoteCommandRunInput } from '../src/remote/remoteAdapter';

function setup(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-fleet-routing-')), source = path.join(root, 'source');
  fs.mkdirSync(source); fs.writeFileSync(path.join(source, 'input.txt'), 'original');
  t.after(() => { assert.equal(path.dirname(root), os.tmpdir()); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, source, state: path.join(root, 'reservations') };
}
function candidate(name: string, status: FleetCommandTarget['status'] = 'ready'): FleetCommandTarget {
  return { name, status, target: { type: 'command', command: process.execPath, args: [name] } };
}
function input(root: string, operationId = 'test-operation'): RemoteCommandRunInput {
  return { repoRoot: root, prompt: '', timeoutMs: 5000, attempt: 1, operationId, log: () => {} };
}
const command = { command: process.execPath, args: ['-e', 'console.log("literal result 雪")'] };
const success = { ok: true, exitCode: 0, durationMs: 1, summary: 'done', stdout: 'done', stderr: '' };

test('offline remotes default to actual local isolated execution and verified file application', async t => {
  const f = setup(t);
  const router = createFleetCommandRouter({ targets: [candidate('offline', 'offline')] }, { reservationRoot: f.state,
    executeRemote: async () => { throw new Error('Offline target must never execute'); } });
  const result = await router.run({ command: process.execPath, args: ['-e', 'let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>{require("fs").writeFileSync("input.txt",s);console.log("local 雪");});'], stdin: 'literal $() ` 雪' }, input(f.source));
  assert.equal(result.ok, true, result.summary); assert.equal(result.stdout, 'local 雪\n');
  assert.equal(fs.readFileSync(path.join(f.source, 'input.txt'), 'utf8'), 'literal $() ` 雪');
});

test('ordered selection skips stale, unknown and offline machines', async t => {
  const f = setup(t), seen: string[] = [];
  const stale = { ...candidate('stale'), lastSeenAt: Date.now() - 60000 };
  const router = createFleetCommandRouter({ targets: [stale, candidate('unknown', 'unknown'), candidate('ready')] }, {
    reservationRoot: f.state, executeRemote: async target => { seen.push(target.name!); return success; },
    executeLocal: async () => { throw new Error('Unexpected local fallback'); } });
  assert.equal((await router.run(command, input(f.source))).ok, true); assert.deepEqual(seen, ['ready']);
});

test('a busy machine queues across independent routers rather than racing its mailbox', async t => {
  const f = setup(t), target = candidate('one'), seen: number[] = []; let active = 0;
  const options = { reservationRoot: f.state, executeRemote: async () => {
    seen.push(++active); await new Promise(resolve => setTimeout(resolve, 70)); active--; return success;
  } };
  const a = createFleetCommandRouter({ targets: [target], pollMs: 10 }, options);
  const b = createFleetCommandRouter({ targets: [target], pollMs: 10 }, options);
  const results = await Promise.all([a.run(command, input(f.source, 'a')), b.run(command, input(f.source, 'b'))]);
  assert(results.every(result => result.ok)); assert.deepEqual(seen, [1, 1]);
});

test('different ready machines run simultaneously under host-global reservations', async t => {
  const f = setup(t), started: string[] = []; let active = 0, maximum = 0;
  const router = createFleetCommandRouter({ targets: [candidate('first'), candidate('second')], pollMs: 10 }, {
    reservationRoot: f.state, executeRemote: async target => {
      started.push(target.name!); maximum = Math.max(maximum, ++active);
      await new Promise(resolve => setTimeout(resolve, 50)); active--; return success;
    } });
  await Promise.all([router.run(command, input(f.source, 'left')), router.run(command, input(f.source, 'right'))]);
  assert.equal(maximum, 2); assert.deepEqual(started.sort(), ['first', 'second']);
});

test('a reservation held by another OS process queues until that process releases it', async t => {
  const f = setup(t), target = candidate('cross-process');
  const script = `const {FileWorkflowStore}=require('@nomi-ai/workflow/node');new FileWorkflowStore(${JSON.stringify(f.state)}).acquireRun(${JSON.stringify(`device-${fleetTargetKey(target)}`)}).then(release=>{console.log('locked');setTimeout(()=>{release();process.exit(0)},180)});`;
  const child = spawn(process.execPath, ['-e', script], { cwd: path.resolve(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = new Promise<number | null>(resolve => child.once('close', resolve));
  await new Promise<void>((resolve, reject) => { child.stdout.once('data', () => resolve()); child.once('error', reject); child.once('exit', code => { if (code) reject(new Error(`Reservation child exited ${code}`)); }); });
  let calledAt = 0; const start = Date.now();
  const router = createFleetCommandRouter({ targets: [target], pollMs: 10 }, { reservationRoot: f.state,
    executeRemote: async () => { calledAt = Date.now(); return success; }, executeLocal: async () => { throw new Error('Busy remote cannot immediately fall back'); } });
  assert.equal((await router.run(command, input(f.source))).ok, true); assert(calledAt - start >= 100);
  assert.equal(await closed, 0);
});

test('unconfirmed cleanup blocks retry and local fallback even after constructing a new router', async t => {
  const f = setup(t); let calls = 0, localCalls = 0;
  const options = { reservationRoot: f.state, executeRemote: async () => { calls++; return { ...success, ok: false, exitCode: null, cleanupPending: true, summary: 'lost execution acknowledgement' }; },
    executeLocal: async () => { localCalls++; return success; } };
  const first = createFleetCommandRouter({ targets: [candidate('first'), candidate('second')] }, options);
  assert.equal((await first.run(command, input(f.source))).cleanupPending, true);
  const next = createFleetCommandRouter({ targets: [candidate('second')] }, options);
  assert.equal((await next.run(command, { ...input(f.source), attempt: 2 })).cleanupPending, true);
  assert.equal(calls, 1); assert.equal(localCalls, 0);
});

test('a saved successful invocation replays without calling a command after a workflow checkpoint interruption', async t => {
  const f = setup(t); let calls = 0;
  const options = { reservationRoot: f.state, executeRemote: async () => { calls++; return success; } };
  const first = createFleetCommandRouter({ targets: [candidate('one')] }, options);
  await first.run(command, input(f.source));
  const resumed = createFleetCommandRouter({ targets: [candidate('another')] }, options);
  assert.equal((await resumed.run(command, { ...input(f.source), attempt: 2 })).stdout, 'done'); assert.equal(calls, 1);
  await assert.rejects(resumed.run({ ...command, args: ['changed'] }, input(f.source)), /different command/);
});

test('a concurrent duplicate operation cannot dispatch on a second machine', async t => {
  const f = setup(t); let calls = 0;
  const router = createFleetCommandRouter({ targets: [candidate('one'), candidate('two')] }, { reservationRoot: f.state,
    executeRemote: async () => { calls++; await new Promise(resolve => setTimeout(resolve, 40)); return success; } });
  const results = await Promise.all([router.run(command, input(f.source)), router.run(command, input(f.source))]);
  assert.equal(calls, 1); assert(results.some(result => result.ok)); assert(results.some(result => result.cleanupPending));
});

test('an unfinished durable operation from a controller crash cannot move to another machine', async t => {
  const f = setup(t), store = new FileWorkflowStore(f.state); let calls = 0;
  const hash = (await import('node:crypto')).createHash('sha256').update('test-operation').digest('hex');
  await store.compareAndSwap(`routing/operations/${hash}`, null, { state: 'invoking', operationId: 'test-operation', attempt: 1 });
  const router = createFleetCommandRouter({ targets: [candidate('new')] }, { reservationRoot: f.state,
    executeRemote: async () => { calls++; return success; }, executeLocal: async () => { calls++; return success; } });
  assert.equal((await router.run(command, input(f.source))).cleanupPending, true); assert.equal(calls, 0);
});

test('a confirmed command failure never invokes a different machine or local fallback', async t => {
  const f = setup(t); let remoteCalls = 0, localCalls = 0;
  const router = createFleetCommandRouter({ targets: [candidate('first'), candidate('second')] }, { reservationRoot: f.state,
    executeRemote: async () => { remoteCalls++; return { ...success, ok: false, exitCode: 2, summary: 'actual CLI failure' }; },
    executeLocal: async () => { localCalls++; return success; } });
  assert.equal((await router.run(command, input(f.source))).exitCode, 2); assert.equal(remoteCalls, 1); assert.equal(localCalls, 0);
});

test('busy queue cancellation never starts a command', async t => {
  const f = setup(t), stop = new AbortController(); let calls = 0;
  const router = createFleetCommandRouter({ targets: [candidate('busy', 'busy')], pollMs: 10 }, { reservationRoot: f.state,
    executeLocal: async () => { calls++; return success; }, executeRemote: async () => { calls++; return success; } });
  const run = router.run(command, { ...input(f.source), signal: stop.signal }); setTimeout(() => stop.abort(new Error('caller cancelled')), 25);
  await assert.rejects(run, /caller cancelled/); assert.equal(calls, 0);
});

test('explicit preflight uses its own operation identity and stops before the task on failure', async t => {
  const f = setup(t), seen: string[] = [];
  const router = createFleetCommandRouter({ targets: [candidate('one')], preflight: { command: 'operator-probe', args: ['--quota'] } }, {
    reservationRoot: f.state, executeRemote: async (_target, invocation, data) => {
      seen.push(`${invocation.command}:${data.operationId}`); return { ...success, ok: false, exitCode: 9 };
    } });
  assert.equal((await router.run(command, input(f.source))).exitCode, 9); assert.deepEqual(seen, ['operator-probe:test-operation:preflight']);
});

test('fleet discovery uses the loopback CSRF session and selects devices without exposing credentials', async t => {
  const f = setup(t), configFile = path.join(f.root, 'controller.json');
  fs.writeFileSync(configFile, JSON.stringify({ url: 'http://127.0.0.1:43127', peerId: 'controller', token: 'private' }));
  const server = http.createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/api/session') response.end(JSON.stringify({ csrf: 'test-csrf' }));
    else if (request.url === '/api/targets' && request.headers['x-nomi-csrf'] === 'test-csrf') response.end(JSON.stringify({ targets: [
      { deviceId: 'device-1', name: 'test-machine', peerId: 'peer-1', status: 'ready', lastSeenAt: Date.now(), controllerConfigFile: configFile, controllerConfig: { token: 'private' } } ] }));
    else { response.statusCode = 403; response.end('{}'); }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const port = (server.address() as import('node:net').AddressInfo).port;
  const targets = await fetchFleetTargets(`http://127.0.0.1:${port}`, ['test-machine']);
  assert.equal(targets.length, 1); assert.equal(targets[0]!.name, 'test-machine');
  assert.equal(JSON.stringify(targets).includes('private'), false);
  await assert.rejects(fetchFleetTargets('https://example.com'), /loopback/);
});

test('local isolated command preserves a concurrent user edit', async t => {
  const f = setup(t);
  const result = await runLocalIsolatedCommand({ command: process.execPath, args: ['-e', 'console.log("edit-ready");setTimeout(()=>require("fs").writeFileSync("input.txt","worker"),50);'] }, {
    ...input(f.source), log: line => { if (line.includes('edit-ready')) fs.writeFileSync(path.join(f.source, 'input.txt'), 'user'); } });
  assert.equal(result.ok, false); assert.match(result.summary, /baseline changed/i);
  assert.equal(fs.readFileSync(path.join(f.source, 'input.txt'), 'utf8'), 'user');
});
