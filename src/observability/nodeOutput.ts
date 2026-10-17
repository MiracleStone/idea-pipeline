import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export type NodeOutputJson = null | boolean | number | string | NodeOutputJson[] | { [key: string]: NodeOutputJson };
export interface NodeOutputEvent { type: string; [key: string]: NodeOutputJson }
export interface NodeOutputIdentity { runId: string; nodePath: string; attempt: number; invocationId: string }
export interface NodeOutputEntry { sequence: number; time: number; event: NodeOutputEvent }
export interface NodeOutputJournal { ref: string; append(event: NodeOutputEvent): void; close(complete?: boolean): void }
export interface NodeOutputPage { identity: NodeOutputIdentity; entries: NodeOutputEntry[]; nextSequence: number; complete: boolean; hasMore: boolean; totalEntries: number }
const REF = /^o-[a-f0-9]{16}\.jsonl$/;
function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value); }
function exact(value: Record<string, unknown>, fields: string[]): boolean { return Object.keys(value).sort().join(',') === [...fields].sort().join(','); }
function json(value: unknown, seen = new Set<object>(), depth = 0): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return;
  if (depth > 100 || !value || typeof value !== 'object' || seen.has(value)) throw new Error('Output event must contain finite, acyclic JSON values');
  if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) throw new Error('Output event must contain plain JSON objects');
  seen.add(value);
  if (Array.isArray(value)) { for (let index = 0; index < value.length; index++) json(value[index], seen, depth + 1); }
  else { for (const item of Object.values(value)) json(item, seen, depth + 1); }
  if (Object.getOwnPropertySymbols(value).length) throw new Error('Output event contains symbol keys');
  seen.delete(value);
}
function event(value: unknown): asserts value is NodeOutputEvent {
  if (!object(value) || typeof value.type !== 'string' || !value.type.trim() || value.type.length > 256) throw new Error('Output event requires a bounded type');
  json(value);
}
function identity(value: unknown): asserts value is NodeOutputIdentity {
  if (!object(value) || !exact(value, ['runId', 'nodePath', 'attempt', 'invocationId'])
    || typeof value.runId !== 'string' || !value.runId.trim() || value.runId.length > 256
    || typeof value.nodePath !== 'string' || !value.nodePath.trim() || value.nodePath.length > 4096
    || !Number.isSafeInteger(value.attempt) || (value.attempt as number) < 1
    || typeof value.invocationId !== 'string' || !/^[a-f0-9]{32}$/.test(value.invocationId)) throw new Error('Invalid output journal identity');
}
function directoryRoot(directory: string, create: boolean): string {
  const absolute = path.resolve(directory);
  if (create) fs.mkdirSync(absolute, { recursive: true });
  const stat = fs.lstatSync(absolute);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Output directory must be a private regular directory');
  return fs.realpathSync(absolute);
}
function write(fd: number, value: unknown): void {
  const buffer = Buffer.from(`${JSON.stringify(value)}\n`, 'utf8');
  let offset = 0;
  while (offset < buffer.length) {
    const written = fs.writeSync(fd, buffer, offset, buffer.length - offset);
    if (written <= 0) throw new Error('Output journal write made no progress');
    offset += written;
  }
  fs.fsyncSync(fd);
}

/** One private append-only journal per invocation; raw text is never truncated. */
export function createNodeOutputJournal(options: { directory: string; runId: string; nodePath: string; attempt: number }): NodeOutputJournal {
  const metadata: NodeOutputIdentity = { runId: options.runId, nodePath: options.nodePath, attempt: options.attempt, invocationId: randomBytes(16).toString('hex') };
  identity(metadata);
  const root = directoryRoot(options.directory, true), ref = `o-${randomBytes(8).toString('hex')}.jsonl`;
  const fd = fs.openSync(path.join(root, ref), 'wx', 0o600);
  let closed = false, poisoned = false, sequence = 0;
  try { write(fd, { kind: 'header', formatVersion: 1, identity: metadata }); }
  catch (error) { fs.closeSync(fd); throw error; }
  return {
    ref,
    append: value => {
      if (closed || poisoned) throw new Error('Output journal is closed or failed');
      event(value);
      try { write(fd, { kind: 'event', sequence: sequence + 1, time: Date.now(), event: value }); sequence++; }
      catch (error) { poisoned = true; throw error; }
    },
    close: (complete = true) => {
      if (closed) return;
      closed = true;
      try { if (!poisoned && complete) write(fd, { kind: 'complete', sequence, time: Date.now() }); }
      finally { fs.closeSync(fd); }
    },
  };
}

/** Reads complete JSONL records only. An active partial final line is retried on the next read. */
export function readNodeOutput(options: { directory: string; ref: string; afterSequence?: number; limit?: number }): NodeOutputPage {
  if (typeof options.ref !== 'string' || !REF.test(options.ref)) throw new Error('Invalid output reference');
  const after = options.afterSequence ?? 0, limit = options.limit ?? 100;
  if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error('Invalid output pagination');
  const file = path.join(directoryRoot(options.directory, false), options.ref), before = fs.lstatSync(file);
  if (!before.isFile() || before.isSymbolicLink()) throw new Error('Output journal must be a regular file, not a link');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  const entries: NodeOutputEntry[] = [];
  let metadata: NodeOutputIdentity | undefined, sequence = 0, complete = false, pending = '';
  const parseLine = (line: string) => {
    let record: unknown;
    try { record = JSON.parse(line); } catch { throw new Error('Corrupt output journal JSON'); }
    if (!object(record) || complete) throw new Error('Corrupt output journal record');
    if (!metadata) {
      if (!exact(record, ['kind', 'formatVersion', 'identity']) || record.kind !== 'header' || record.formatVersion !== 1) throw new Error('Invalid output journal header');
      identity(record.identity); metadata = record.identity; return;
    }
    if (record.kind === 'complete') {
      if (!exact(record, ['kind', 'sequence', 'time']) || record.sequence !== sequence || !Number.isSafeInteger(record.time) || (record.time as number) < 0) throw new Error('Invalid output completion footer');
      complete = true; return;
    }
    if (!exact(record, ['kind', 'sequence', 'time', 'event']) || record.kind !== 'event' || record.sequence !== sequence + 1 || !Number.isSafeInteger(record.time) || (record.time as number) < 0) throw new Error('Invalid output event sequence');
    event(record.event); sequence++;
    if (sequence > after && entries.length < limit) entries.push({ sequence, time: record.time as number, event: record.event });
  };
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) throw new Error('Output journal changed while opening');
    const decoder = new TextDecoder('utf-8', { fatal: true }), buffer = Buffer.alloc(64 * 1024);
    // Read only the size observed at open: concurrent appends belong to the next snapshot.
    let offset = 0;
    while (offset < opened.size) {
      const count = fs.readSync(fd, buffer, 0, Math.min(buffer.length, opened.size - offset), offset);
      if (!count) throw new Error('Output journal was truncated while reading');
      offset += count; pending += decoder.decode(buffer.subarray(0, count), { stream: true });
      let newline: number;
      while ((newline = pending.indexOf('\n')) >= 0) { parseLine(pending.slice(0, newline)); pending = pending.slice(newline + 1); }
    }
    // Keep an incomplete UTF-8 codepoint at an active tail for the next snapshot.
    // A completed file must finish its decoder and cannot hide trailing bytes.
    if (complete) pending += decoder.decode();
    if (!metadata || (complete && pending.length)) throw new Error('Corrupt output journal tail');
    if (after > sequence) throw new Error('Output cursor exceeds journal sequence');
    const nextSequence = entries.at(-1)?.sequence ?? after;
    return { identity: metadata, entries, nextSequence, complete, hasMore: nextSequence < sequence, totalEntries: sequence };
  } finally { fs.closeSync(fd); }
}
