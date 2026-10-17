import assert from 'node:assert/strict';
import test from 'node:test';
import net from 'node:net';
import { MemoryWorkflowStore } from '@nomi-ai/workflow';
import { createCentralScheduler, type AgentSession } from '../src/coordination/centralScheduler';

async function post(session: AgentSession, route: string, body: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(`${session.endpoint}/v1/${route}`, { method: 'POST', headers: { Authorization: `Bearer ${session.token}`, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
}

test('central scheduler persists ordered concurrent messages, deduplicates, and restarts without lost mail', async t => {
  const store = new MemoryWorkflowStore();
  let scheduler = await createCentralScheduler({ store, runId: 'ordered', taskIds: ['a', 'b'] });
  t.after(() => scheduler.close());
  const a = await scheduler.openSession('a', 1);
  const sent = await Promise.all(Array.from({ length: 20 }, (_, index) => post(a, 'send', { to: 'b', body: `message ${index}`, idempotencyKey: String(index), type: 'request' })));
  assert(sent.every(result => result.status === 200));
  assert.equal((await post(a, 'send', { to: 'b', body: 'message 0', idempotencyKey: '0', type: 'request' })).body.message.sequence, sent[0]!.body.message.sequence);
  assert.equal((await post(a, 'send', { to: 'b', body: 'different', idempotencyKey: '0' })).status, 409);
  await scheduler.close();
  scheduler = await createCentralScheduler({ store, runId: 'ordered', taskIds: ['a', 'b'] });
  const b = await scheduler.openSession('b', 1);
  const inbox = await post(b, 'inbox', {});
  assert.equal(inbox.status, 200); assert.equal(inbox.body.messages.length, 20);
  assert.deepEqual(inbox.body.messages.map((message: any) => message.sequence), Array.from({ length: 20 }, (_, index) => index + 1));
  assert.equal(inbox.body.nextCursor, 20);
  assert.equal((await post(b, 'inbox', { after: 20 })).body.messages.length, 0);
  assert.equal((await post({ ...a, endpoint: b.endpoint }, 'status', {})).status, 401);
});

test('tokens bind identity, rotate per attempt, reject cross-run and Origin, and revoke on completion', async t => {
  const store = new MemoryWorkflowStore();
  const scheduler = await createCentralScheduler({ store, runId: 'identity', taskIds: ['a', 'b'] });
  const other = await createCentralScheduler({ store, runId: 'other', taskIds: ['a', 'b'] });
  t.after(async () => { await scheduler.close(); await other.close(); });
  const old = await scheduler.openSession('a', 1);
  assert.equal((await post(old, 'send', { from: 'b', to: 'b', body: 'spoof' })).status, 400);
  assert.equal((await post(old, 'send', { runId: 'other', to: 'b', body: 'cross' })).status, 400);
  assert.equal((await post(old, 'send', { to: 'unknown', body: 'bad' })).status, 400);
  assert.equal((await post(old, 'status', {}, { Origin: 'http://evil.example' })).status, 403);
  assert.equal((await post(old, 'send', { to: 'b', body: 'x'.repeat(16385) })).status, 400);
  const rotated = await scheduler.openSession('a', 2);
  assert.equal((await post(old, 'status', {})).status, 401);
  await assert.rejects(scheduler.openSession('a', 1), /attempt/);
  const alien = await other.openSession('a', 1);
  assert.equal((await post({ ...alien, endpoint: rotated.endpoint }, 'status', {})).status, 401);
  assert.equal((await post(rotated, 'send', { to: 'b', body: 'hello' })).body.message.from, 'a');
  await scheduler.setTaskState('a', 'completed', 'done');
  assert.equal((await post(rotated, 'status', {})).status, 401);
  await assert.rejects(scheduler.openSession('a', 3), /terminal/);
});

test('failed persistence never acknowledges a send or changes in-memory mailbox', async t => {
  const backing = new MemoryWorkflowStore(); let fail = false;
  const store = { acquireRun: backing.acquireRun.bind(backing), read: backing.read.bind(backing), putArtifact: backing.putArtifact.bind(backing), getArtifact: backing.getArtifact.bind(backing), compareAndSwap: async (...args: Parameters<typeof backing.compareAndSwap>) => { if (fail) throw new Error('disk unavailable'); return backing.compareAndSwap(...args); } };
  const scheduler = await createCentralScheduler({ store, runId: 'failure', taskIds: ['a', 'b'] });
  t.after(() => scheduler.close());
  const a = await scheduler.openSession('a', 1), b = await scheduler.openSession('b', 1);
  fail = true;
  assert.equal((await post(a, 'send', { to: 'b', body: 'not committed', idempotencyKey: 'retry' })).status, 500);
  assert.deepEqual((await post(b, 'inbox', {})).body.messages, []);
  fail = false;
  assert.equal((await post(a, 'send', { to: 'b', body: 'not committed', idempotencyKey: 'retry' })).body.message.sequence, 1);
});

test('inbox pagination does not skip messages and close terminates incomplete HTTP connections', async t => {
  const scheduler = await createCentralScheduler({ store: new MemoryWorkflowStore(), runId: 'pages', taskIds: ['a', 'b'] });
  t.after(() => scheduler.close());
  const a = await scheduler.openSession('a', 1), b = await scheduler.openSession('b', 1);
  for (let index = 0; index < 105; index++) assert.equal((await post(a, 'send', { to: 'b', body: String(index) })).status, 200);
  const first = await post(b, 'inbox', {});
  assert.equal(first.body.messages.length, 100); assert.equal(first.body.nextCursor, 100);
  const second = await post(b, 'inbox', { after: first.body.nextCursor });
  assert.equal(second.body.messages.length, 5); assert.equal(second.body.nextCursor, 105);
  const socket = net.connect({ host: '127.0.0.1', port: Number(new URL(a.endpoint).port) });
  await new Promise<void>(resolve => socket.once('connect', resolve));
  socket.write('POST /v1/send HTTP/1.1\r\nHost: localhost\r\nContent-Length: 10000\r\n');
  await scheduler.close();
  socket.destroy();
});
