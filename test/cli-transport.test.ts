import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

import { readCliJsonLines, resolveCliLaunch } from '../src/adapters/cliTransport';

test('CLI JSONL preserves split UTF-8 and Unicode separators, and splits only LF', () => {
  const stream = new PassThrough(), events: Record<string, unknown>[] = [], errors: string[] = [];
  const reader = readCliJsonLines(stream, event => events.push(event), error => errors.push(error));
  const frame = Buffer.from(JSON.stringify({ text: '雪\u2028line\u2029paragraph' }));
  const snow = frame.indexOf(Buffer.from('雪'));
  stream.write(frame.subarray(0, snow + 1)); stream.write(frame.subarray(snow + 1)); stream.write('\r\n');
  stream.write('{"type":"last"}'); reader.finish(); reader.finish();
  assert.deepEqual(events, [{ text: '雪\u2028line\u2029paragraph' }, { type: 'last' }]);
  assert.deepEqual(errors, []);
});

test('CLI JSONL rejects malformed or oversized frames and stops retaining input', () => {
  for (const frame of ['not json\n', `${JSON.stringify({ text: 'a'.repeat(40) })}\n`, 'a'.repeat(80)]) {
    const stream = new PassThrough(), events: Record<string, unknown>[] = [], errors: string[] = [];
    const reader = readCliJsonLines(stream, event => events.push(event), error => errors.push(error), 32);
    stream.write(frame); stream.write('{"ignored":true}\n'); reader.finish();
    assert.equal(errors.length, 1); assert.deepEqual(events, []);
  }
});

test('Windows launch resolution selects installed native or npm JS without shell commands', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-cli-entrypoint-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const native = path.join(root, 'pi.exe'); fs.writeFileSync(native, 'not executed');
  assert.deepEqual(resolveCliLaunch('pi', [], { PATH: root }, 'win32'), { command: native, prefixArgs: [] });
  assert.deepEqual(resolveCliLaunch(native, [], {}, 'win32'), { command: native, prefixArgs: [] });
  fs.unlinkSync(native); fs.writeFileSync(path.join(root, 'pi.cmd'), 'never run this shell shim');
  const packageRoot = path.join(root, 'node_modules', '@earendil-works', 'pi-coding-agent');
  fs.mkdirSync(path.join(packageRoot, 'dist', 'bundle'), { recursive: true });
  const script = path.join(packageRoot, 'dist', 'bundle', 'cli.js'); fs.writeFileSync(script, '// not executed');
  fs.writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent', bin: { pi: 'dist/bundle/cli.js' } }));
  assert.deepEqual(resolveCliLaunch('pi', ['@earendil-works/pi-coding-agent'], { Path: root }, 'win32'), { command: process.execPath, prefixArgs: [script] });
  fs.writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent', bin: { pi: '../../escape.js' } }));
  assert.throws(() => resolveCliLaunch('pi', ['@earendil-works/pi-coding-agent'], { PATH: root }, 'win32'), /No shell-free Windows entrypoint/);
  assert.deepEqual(resolveCliLaunch('pi', [], {}, 'linux'), { command: 'pi', prefixArgs: [] });
});

test('Windows local npm .bin layouts and legacy pi package manifests are supported', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-cli-local-npm-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'node_modules', '.bin'); fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'pi.cmd'), 'never run');
  const packageRoot = path.join(root, 'node_modules', '@mariozechner', 'pi-coding-agent');
  fs.mkdirSync(path.join(packageRoot, 'dist'), { recursive: true });
  const script = path.join(packageRoot, 'dist', 'cli.js'); fs.writeFileSync(script, '// not executed');
  fs.writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({ name: '@mariozechner/pi-coding-agent', bin: { pi: 'dist/cli.js' } }));
  assert.deepEqual(resolveCliLaunch('pi', ['@mariozechner/pi-coding-agent'], { PATH: bin }, 'win32'), { command: process.execPath, prefixArgs: [script] });
});
