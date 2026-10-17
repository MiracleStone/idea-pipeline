import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createNodeOutputJournal, readNodeOutput } from '../src/observability/nodeOutput';

function fixture(t: TestContext) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-node-output-'));
  t.after(() => { assert.equal(path.dirname(directory), os.tmpdir()); fs.rmSync(directory, { recursive: true, force: true }); });
  return directory;
}
test('journal preserves full unicode/raw output and whole-event pagination across independent attempts and invocations', t => {
  const directory = fixture(t), first = createNodeOutputJournal({ directory, runId: 'run', nodePath: 'sub/task', attempt: 1 });
  const raw = 'raw\n雪🙂'.repeat(30000);
  first.append({ type: 'transport.raw', text: raw }); first.append({ type: 'progress', detail: { stage: 'working', count: 2 } });
  const active = readNodeOutput({ directory, ref: first.ref, limit: 1 });
  assert.equal(active.complete, false); assert.equal(active.entries.length, 1); assert.equal(active.entries[0]!.event.text, raw); assert.equal(active.nextSequence, 1);
  first.close(); first.close();
  const completedFirst = readNodeOutput({ directory, ref: first.ref, limit: 1 });
  assert.equal(completedFirst.complete, true); assert.equal(completedFirst.hasMore, true); assert.equal(completedFirst.totalEntries, 2);
  const remaining = readNodeOutput({ directory, ref: first.ref, afterSequence: active.nextSequence, limit: 1 });
  assert.equal(remaining.entries[0]!.sequence, 2); assert.equal(remaining.complete, true); assert.equal(remaining.identity.nodePath, 'sub/task');
  assert.equal(remaining.hasMore, false); assert.equal(remaining.totalEntries, 2);
  const exhausted = readNodeOutput({ directory, ref: first.ref, afterSequence: remaining.nextSequence, limit: 1 });
  assert.equal(exhausted.entries.length, 0); assert.equal(exhausted.hasMore, false); assert.equal(exhausted.totalEntries, 2);
  assert.throws(() => first.append({ type: 'late' }), /closed/);
  const sameAttempt = createNodeOutputJournal({ directory, runId: 'run', nodePath: 'sub/task', attempt: 1 }); sameAttempt.append({ type: 'result', ok: false }); sameAttempt.close();
  const retry = createNodeOutputJournal({ directory, runId: 'run', nodePath: 'sub/task', attempt: 2 }); retry.append({ type: 'result', cancelled: true }); retry.close();
  const other = readNodeOutput({ directory, ref: sameAttempt.ref }), second = readNodeOutput({ directory, ref: retry.ref });
  assert.notEqual(first.ref, sameAttempt.ref); assert.notEqual(active.identity.invocationId, other.identity.invocationId);
  assert.equal(other.entries.length, 1); assert.equal(second.identity.attempt, 2); assert.equal(second.entries[0]!.event.cancelled, true);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(directory, first.ref)).mode & 0o777, 0o600);
});
test('active partial tail never advances cursor and becomes available exactly once when its line finishes', t => {
  const directory = fixture(t), journal = createNodeOutputJournal({ directory, runId: 'partial', nodePath: 'worker', attempt: 1 });
  journal.append({ type: 'log', text: 'complete first' });
  journal.close();
  const file = path.join(directory, journal.ref), tail = JSON.stringify({ kind: 'event', sequence: 2, time: Date.now(), event: { type: 'raw', text: '完整🙂tail' } });
  // Emulate the on-disk snapshot of an active process, with no completion footer.
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').split('\n').slice(0, 2).join('\n') + '\n');
  fs.appendFileSync(file, tail.slice(0, -2));
  const page = readNodeOutput({ directory, ref: journal.ref }); assert.equal(page.entries.length, 1); assert.equal(page.nextSequence, 1); assert.equal(page.complete, false);
  fs.appendFileSync(file, `${tail.slice(-2)}\n`);
  const next = readNodeOutput({ directory, ref: journal.ref, afterSequence: page.nextSequence });
  assert.equal(next.entries.length, 1); assert.equal(next.entries[0]!.event.text, '完整🙂tail'); assert.equal(next.nextSequence, 2);
  fs.appendFileSync(file, JSON.stringify({ kind: 'complete', sequence: 2, time: Date.now() }) + '\n');
  assert.equal(readNodeOutput({ directory, ref: journal.ref }).complete, true);
});
test('reader rejects arbitrary files, traversal, links, forged metadata, corrupt sequences and footer trailing data', t => {
  const directory = fixture(t), journal = createNodeOutputJournal({ directory, runId: 'safe', nodePath: 'task', attempt: 1 });
  journal.append({ type: 'log', text: 'safe' }); journal.close();
  for (const ref of ['../session.json', 'session.json', 'prompt.txt', path.join(directory, journal.ref), 'o-0000000000000000.jsonl/../session.json']) assert.throws(() => readNodeOutput({ directory, ref }), /reference/);
  const file = path.join(directory, journal.ref), original = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, original.replace('"attempt":1', '"attempt":0')); assert.throws(() => readNodeOutput({ directory, ref: journal.ref }), /identity/);
  fs.writeFileSync(file, original.replace('"sequence":1', '"sequence":4')); assert.throws(() => readNodeOutput({ directory, ref: journal.ref }), /sequence/);
  fs.writeFileSync(file, `${original}{"anything":true}\n`); assert.throws(() => readNodeOutput({ directory, ref: journal.ref }), /record/);
  fs.writeFileSync(file, original);
  assert.throws(() => readNodeOutput({ directory, ref: journal.ref, afterSequence: 2 }), /cursor/);
  assert.throws(() => readNodeOutput({ directory, ref: journal.ref, limit: 0 }), /pagination/);
  if (process.platform !== 'win32') {
    const link = 'o-0000000000000000.jsonl'; fs.symlinkSync(file, path.join(directory, link));
    assert.throws(() => readNodeOutput({ directory, ref: link }), /link/);
  }
});
test('append rejects non-JSON values without consuming sequence', t => {
  const directory = fixture(t), journal = createNodeOutputJournal({ directory, runId: 'json', nodePath: 'task', attempt: 1 });
  assert.throws(() => journal.append({ type: 'bad', number: NaN }), /JSON/);
  assert.throws(() => journal.append({ type: 'bad', absent: undefined } as never), /JSON/);
  const cyclic: Record<string, unknown> = { type: 'bad' }; cyclic.self = cyclic;
  assert.throws(() => journal.append(cyclic as never), /JSON/);
  journal.append({ type: 'valid', text: 'still first' }); journal.close();
  assert.equal(readNodeOutput({ directory, ref: journal.ref }).entries[0]!.sequence, 1);
});

test('append handles partial writes and surfaces storage failure without certifying completion', t => {
  const directory = fixture(t), original = fs.writeSync;
  const journal = createNodeOutputJournal({ directory, runId: 'writes', nodePath: 'task', attempt: 1 });
  try {
    fs.writeSync = ((fd: number, buffer: Buffer, offset: number, length: number) => original(fd, buffer, offset, Math.min(length, 7))) as typeof fs.writeSync;
    journal.append({ type: 'raw', text: '雪🙂partial'.repeat(1000) });
    assert.equal(readNodeOutput({ directory, ref: journal.ref }).entries[0]!.event.text, '雪🙂partial'.repeat(1000));
    fs.writeSync = (() => { throw new Error('simulated disk failure'); }) as typeof fs.writeSync;
    assert.throws(() => journal.append({ type: 'failed write' }), /disk failure/);
    assert.throws(() => journal.append({ type: 'subsequent' }), /failed/);
    journal.close(); journal.close();
  } finally { fs.writeSync = original; journal.close(); }
  const page = readNodeOutput({ directory, ref: journal.ref }); assert.equal(page.complete, false); assert.equal(page.entries.length, 1);
});

test('explicit incomplete close preserves readable output without a completion footer', t => {
  const directory = fixture(t), journal = createNodeOutputJournal({ directory, runId: 'cleanup-pending', nodePath: 'task', attempt: 1 });
  journal.append({ type: 'transport.raw', text: 'all output captured so far\n雪🙂' });
  journal.append({ type: 'result', cleanupPending: true });
  journal.close(false); journal.close();
  const page = readNodeOutput({ directory, ref: journal.ref });
  assert.equal(page.complete, false); assert.equal(page.entries.length, 2); assert.equal(page.nextSequence, 2);
  assert.equal(page.entries[0]!.event.text, 'all output captured so far\n雪🙂');
  assert(!fs.readFileSync(path.join(directory, journal.ref), 'utf8').includes('"kind":"complete"'));
  assert.throws(() => journal.append({ type: 'late' }), /closed/);
});
