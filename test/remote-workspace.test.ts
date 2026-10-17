import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import {
  applyWorkspaceChanges, captureWorkspace, diffWorkspace, materializeWorkspace,
  validateSnapshot, type WorkspaceSnapshot,
} from '../src/remote/workspace';

function fixture(t: TestContext) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-remote-workspace-'));
  const root = fs.realpathSync(directory);
  t.after(() => {
    const resolved = path.resolve(root);
    assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()));
    assert(path.basename(resolved).startsWith('nomi-remote-workspace-'));
    assert(!fs.lstatSync(resolved).isSymbolicLink());
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  const source = path.join(root, 'source'), remote = path.join(root, 'remote');
  fs.mkdirSync(source);
  return { root, source, remote };
}

function write(root: string, name: string, content: string | Buffer): void {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function git(root: string, ...args: string[]): string {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (name.startsWith('GIT_')) delete env[name];
  return execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], { cwd: root, env, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function poisoned(baseline: WorkspaceSnapshot, relative: string): WorkspaceSnapshot {
  return { ...baseline, files: [{ ...baseline.files[0]!, path: relative }] };
}

test('changed-files conflict scope delivers disjoint parallel edits while preserving same-file conflicts', (t) => {
  const { source, remote, root } = fixture(t);
  write(source, 'a.txt', 'a before'); write(source, 'b.txt', 'b before');
  const baseline = captureWorkspace(source);
  materializeWorkspace(remote, baseline);
  const sibling = path.join(root, 'sibling'); materializeWorkspace(sibling, baseline);
  write(remote, 'a.txt', 'a after'); write(sibling, 'b.txt', 'b after');
  const first = diffWorkspace(remote, baseline), second = diffWorkspace(sibling, baseline);
  applyWorkspaceChanges(source, baseline, first, { conflictScope: 'changed-files' });
  assert.throws(() => applyWorkspaceChanges(source, baseline, second), /baseline changed: a.txt/);
  applyWorkspaceChanges(source, baseline, second, { conflictScope: 'changed-files' });
  assert.equal(fs.readFileSync(path.join(source, 'a.txt'), 'utf8'), 'a after');
  assert.equal(fs.readFileSync(path.join(source, 'b.txt'), 'utf8'), 'b after');
  assert.doesNotThrow(() => applyWorkspaceChanges(source, baseline, [], { conflictScope: 'changed-files' }));
  assert.throws(() => applyWorkspaceChanges(source, baseline, first, { conflictScope: 'changed-files' }), /baseline changed: a.txt/);
  assert.throws(() => applyWorkspaceChanges(source, baseline, [null as never], { conflictScope: 'changed-files' }), /Invalid workspace change/);
});

test('captures Git working bytes, untracked source and summary while excluding ignores, credentials and caches', (t) => {
  const { source } = fixture(t);
  git(source, 'init');
  write(source, '.gitignore', 'ignored/\n');
  write(source, 'tracked.txt', 'staged');
  git(source, 'add', '.gitignore', 'tracked.txt');
  write(source, 'tracked.txt', 'working tree');
  write(source, 'new.txt', 'untracked');
  write(source, '.commit-summary.md', 'prefix: feat');
  for (const name of ['ignored/a.txt', '.env', '.env.local', '.aws/credentials', '.ssh/config', '.codex/config.toml',
    'node_modules/a.txt', 'generated/a.txt', '.cache/a.txt', 'dist/a.txt', '_cache/a.txt']) write(source, name, 'omit');
  write(source, '.env.example', 'EXAMPLE=value');
  const snapshot = captureWorkspace(source);
  assert.deepEqual(snapshot.files.map(file => file.path), ['.commit-summary.md', '.env.example', '.gitignore', 'new.txt', 'tracked.txt']);
  assert.equal(Buffer.from(snapshot.files.find(file => file.path === 'tracked.txt')!.content, 'base64').toString(), 'working tree');
  validateSnapshot(snapshot);
});

test('includePaths captures only selected relative inputs and explicitly includes ignored source, with hard excludes retained', (t) => {
  const { source } = fixture(t);
  git(source, 'init');
  write(source, '.gitignore', 'ignored/\n');
  write(source, 'src/a.ts', 'source');
  write(source, 'ignored/input.txt', 'explicit input');
  write(source, 'big-assets/omit.bin', Buffer.alloc(1024));
  write(source, '.env', 'omit');
  write(source, '.cache/omit', 'omit');
  assert.deepEqual(captureWorkspace(source, { includePaths: ['src', 'ignored/input.txt', '.env', '.cache'] }).files.map(file => file.path), ['ignored/input.txt', 'src/a.ts']);
  assert.deepEqual(captureWorkspace(source, { includePaths: [] }).files, []);
  assert.throws(() => captureWorkspace(source, { includePaths: ['../outside'] }), /Invalid workspace path/);
  assert.throws(() => captureWorkspace(source, { includePaths: [source] }), /Invalid workspace path/);
});

test('materializes binary files, transfers edit/create/delete and ignores remote build caches', (t) => {
  const { source, remote } = fixture(t);
  const bytes = Buffer.from([0, 255, 13, 10, 128, 0]);
  write(source, 'src/original.bin', bytes);
  write(source, 'remove.txt', 'remove');
  const baseline = captureWorkspace(source);
  materializeWorkspace(remote, baseline);
  assert.deepEqual(fs.readFileSync(path.join(remote, 'src/original.bin')), bytes);
  write(remote, 'src/original.bin', Buffer.from([5, 255, 0]));
  fs.unlinkSync(path.join(remote, 'remove.txt'));
  write(remote, 'new/empty.txt', '');
  write(remote, '.commit-summary.md', 'prefix: fix');
  write(remote, 'node_modules/ignore', 'build');
  write(remote, 'generated/ignore', 'build');
  write(remote, '.cache/ignore', 'build');
  const changes = diffWorkspace(remote, baseline);
  assert.deepEqual(changes.map(change => change.path), ['.commit-summary.md', 'new/empty.txt', 'remove.txt', 'src/original.bin']);
  assert.equal(changes.find(change => change.path === 'remove.txt')!.file, null);
  applyWorkspaceChanges(source, baseline, changes);
  assert.deepEqual(fs.readFileSync(path.join(source, 'src/original.bin')), Buffer.from([5, 255, 0]));
  assert.equal(fs.existsSync(path.join(source, 'remove.txt')), false);
  assert.equal(fs.readFileSync(path.join(source, 'new/empty.txt'), 'utf8'), '');
  assert.equal(captureWorkspace(source).hash, captureWorkspace(remote).hash);
});

test('selected source inputs can apply safely while untransferred local files remain intact', (t) => {
  const { source, remote } = fixture(t);
  write(source, 'src/input.txt', 'before');
  write(source, 'local-only.txt', 'user work');
  const baseline = captureWorkspace(source, { includePaths: ['src'] });
  materializeWorkspace(remote, baseline);
  write(remote, 'src/input.txt', 'after');
  applyWorkspaceChanges(source, baseline, diffWorkspace(remote, baseline));
  assert.equal(fs.readFileSync(path.join(source, 'local-only.txt'), 'utf8'), 'user work');
  assert.equal(fs.readFileSync(path.join(source, 'src/input.txt'), 'utf8'), 'after');
});

test('includePaths covering ideas excludes active logs so appended progress does not drift the selected baseline', (t) => {
  const { source, remote } = fixture(t);
  git(source, 'init');
  write(source, '.gitignore', '*.log\n');
  write(source, 'ideas/in-progress/demo/plan.md', 'implement');
  write(source, 'ideas/in-progress/demo.log', 'progress before capture\n');
  // Hard exclusion also applies to an accidentally tracked active log.
  git(source, 'add', '-f', 'ideas/in-progress/demo.log');
  assert(!captureWorkspace(source).files.some(file => file.path.endsWith('demo.log')));
  const baseline = captureWorkspace(source, { includePaths: ['ideas'] });
  assert.deepEqual(baseline.files.map(file => file.path), ['ideas/in-progress/demo/plan.md']);
  materializeWorkspace(remote, baseline);
  write(remote, 'ideas/in-progress/demo/plan.md', 'implemented');
  fs.appendFileSync(path.join(source, 'ideas/in-progress/demo.log'), 'streamed remote progress\n');
  applyWorkspaceChanges(source, baseline, diffWorkspace(remote, baseline));
  assert.equal(fs.readFileSync(path.join(source, 'ideas/in-progress/demo/plan.md'), 'utf8'), 'implemented');
  assert.equal(fs.readFileSync(path.join(source, 'ideas/in-progress/demo.log'), 'utf8'), 'progress before capture\nstreamed remote progress\n');
  assert.throws(() => validateSnapshot(poisoned(baseline, 'custom-state/in-progress/another.log')), /Excluded workspace path/);
});

test('successive attempts update the ignored commit summary and limited selections preserve that delivery context', (t) => {
  const { root, source, remote } = fixture(t);
  git(source, 'init');
  write(source, '.gitignore', '.commit-summary.md\nignored/\n');
  write(source, 'input.txt', 'source');
  write(source, 'ignored/runtime.txt', 'not delivery context');
  git(source, 'add', '.gitignore', 'input.txt');
  const first = captureWorkspace(source);
  assert(!first.files.some(file => file.path === '.commit-summary.md'));
  materializeWorkspace(remote, first);
  write(remote, '.commit-summary.md', 'first attempt summary');
  applyWorkspaceChanges(source, first, diffWorkspace(remote, first));
  const second = captureWorkspace(source);
  assert(second.files.some(file => file.path === '.commit-summary.md'));
  assert(!second.files.some(file => file.path === 'ignored/runtime.txt'));
  const secondRemote = path.join(root, 'second-remote');
  materializeWorkspace(secondRemote, second);
  write(secondRemote, '.commit-summary.md', 'repaired attempt summary');
  const changes = diffWorkspace(secondRemote, second);
  assert.equal(changes[0]!.beforeHash, second.files.find(file => file.path === '.commit-summary.md')!.hash);
  applyWorkspaceChanges(source, second, changes);
  assert.equal(fs.readFileSync(path.join(source, '.commit-summary.md'), 'utf8'), 'repaired attempt summary');
  assert.deepEqual(captureWorkspace(source, { includePaths: ['input.txt'] }).files.map(file => file.path), ['.commit-summary.md', 'input.txt']);
  assert.equal(fs.readFileSync(path.join(source, 'ignored/runtime.txt'), 'utf8'), 'not delivery context');
});

test('untransferred existing output collisions and any selected baseline drift prevent every write', (t) => {
  const { source, remote } = fixture(t);
  write(source, 'src/a.txt', 'a');
  write(source, 'src/b.txt', 'b');
  write(source, 'local-only.txt', 'user work');
  const baseline = captureWorkspace(source, { includePaths: ['src'] });
  materializeWorkspace(remote, baseline);
  write(remote, 'src/a.txt', 'remote');
  write(remote, 'local-only.txt', 'remote collision');
  assert.throws(() => applyWorkspaceChanges(source, baseline, diffWorkspace(remote, baseline)), /already exists/);
  assert.equal(fs.readFileSync(path.join(source, 'src/a.txt'), 'utf8'), 'a');
  fs.unlinkSync(path.join(remote, 'local-only.txt'));
  write(source, 'src/b.txt', 'new user edit');
  assert.throws(() => applyWorkspaceChanges(source, baseline, diffWorkspace(remote, baseline)), /baseline changed/);
  assert.equal(fs.readFileSync(path.join(source, 'src/a.txt'), 'utf8'), 'a');
  assert.equal(fs.readFileSync(path.join(source, 'src/b.txt'), 'utf8'), 'new user edit');
});

test('rejects invalid hashes, base64, traversal, device paths, credential outputs and case collisions', (t) => {
  const { source } = fixture(t);
  write(source, 'file.txt', 'source');
  const baseline = captureWorkspace(source);
  for (const relative of ['../escape', '/escape', 'C:/escape', 'a\\b', 'a/../b', '.git/config', '.env.production', '.aws/key', 'NUL.txt', 'a:stream', 'a./file']) {
    assert.throws(() => validateSnapshot(poisoned(baseline, relative)), /workspace path/i);
  }
  assert.throws(() => validateSnapshot({ ...baseline, hash: '0'.repeat(64) }), /snapshot hash/);
  assert.throws(() => validateSnapshot({ ...baseline, files: [{ ...baseline.files[0]!, hash: '0'.repeat(64) }] }), /file hash/);
  assert.throws(() => validateSnapshot({ ...baseline, files: [{ ...baseline.files[0]!, content: '!!!!' }] }), /base64/);
  assert.throws(() => validateSnapshot({ ...baseline, files: [baseline.files[0]!, { ...baseline.files[0]!, path: 'FILE.txt' }] }), /case collision/);
  assert.throws(() => validateSnapshot({ ...baseline, files: [{ ...baseline.files[0]!, path: 'Dir/a.txt' }, { ...baseline.files[0]!, path: 'dir/b.txt' }] }), /case collision/);
  assert.throws(() => validateSnapshot({ ...baseline, files: [baseline.files[0]!, { ...baseline.files[0]!, path: 'file.txt/child' }] }), /file\/directory collision/);
});

test('new remote files cannot create a differently cased sibling of an unselected local directory', (t) => {
  const { source, remote } = fixture(t);
  write(source, 'input.txt', 'selected');
  write(source, 'Local/user.txt', 'unselected');
  const baseline = captureWorkspace(source, { includePaths: ['input.txt'] });
  materializeWorkspace(remote, baseline);
  write(remote, 'local/new.txt', 'remote');
  assert.throws(() => applyWorkspaceChanges(source, baseline, diffWorkspace(remote, baseline)), /case collision/);
  assert.equal(fs.readFileSync(path.join(source, 'Local/user.txt'), 'utf8'), 'unselected');
  assert.equal(fs.existsSync(path.join(source, 'Local/new.txt')), false);
});

test('enforces decoded byte limits at capture, validation and remote diff', (t) => {
  const { source, remote } = fixture(t);
  write(source, 'input.txt', '1234');
  const baseline = captureWorkspace(source, { maxBytes: 4 });
  validateSnapshot(baseline, 4);
  assert.throws(() => captureWorkspace(source, { maxBytes: 3 }), /maxBytes/);
  assert.throws(() => validateSnapshot(baseline, 3), /maxBytes/);
  assert.throws(() => captureWorkspace(source, { maxBytes: 0 }), /positive integer/);
  materializeWorkspace(remote, baseline);
  write(remote, 'new.txt', '5');
  assert.throws(() => diffWorkspace(remote, baseline, 4), /maxBytes/);
});

test('beforeHash mismatch, duplicate output and invalid output content cause no write', (t) => {
  const { source, remote } = fixture(t);
  write(source, 'a.txt', 'before');
  const baseline = captureWorkspace(source);
  materializeWorkspace(remote, baseline);
  write(remote, 'a.txt', 'after');
  const [change] = diffWorkspace(remote, baseline);
  assert.throws(() => applyWorkspaceChanges(source, baseline, [{ ...change!, beforeHash: '0'.repeat(64) }]), /beforeHash/);
  assert.throws(() => applyWorkspaceChanges(source, baseline, [change!, change!]), /Duplicate/);
  assert.throws(() => applyWorkspaceChanges(source, baseline, [{ ...change!, file: { ...change!.file!, content: '!!!!' } }]), /base64/);
  assert.equal(fs.readFileSync(path.join(source, 'a.txt'), 'utf8'), 'before');
});

test('does not follow directory links during capture, materialization or apply', (t) => {
  const { root, source, remote } = fixture(t);
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  write(outside, 'keep.txt', 'outside user work');
  const link = path.join(source, 'linked');
  fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => captureWorkspace(source), /link/);
  assert.throws(() => captureWorkspace(source, { includePaths: ['linked/keep.txt'] }), /link/);
  fs.unlinkSync(link);
  write(source, 'src/input.txt', 'before');
  const baseline = captureWorkspace(source);
  materializeWorkspace(remote, baseline);
  write(remote, 'src/input.txt', 'after');
  fs.renameSync(path.join(source, 'src'), path.join(source, 'saved-src'));
  fs.symlinkSync(outside, path.join(source, 'src'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => applyWorkspaceChanges(source, baseline, diffWorkspace(remote, baseline)), /link/);
  assert.throws(() => materializeWorkspace(path.join(source, 'src'), baseline), /link/);
  assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'outside user work');
  assert.equal(fs.existsSync(path.join(outside, 'input.txt')), false);
});

test('rolls back its earlier edits and deletions when a later atomic write fails', (t) => {
  const { source, remote } = fixture(t);
  write(source, 'a.txt', 'a before');
  write(source, 'b.txt', 'b before');
  const baseline = captureWorkspace(source);
  materializeWorkspace(remote, baseline);
  write(remote, 'a.txt', 'a after');
  fs.unlinkSync(path.join(remote, 'b.txt'));
  write(remote, 'new/c.txt', 'new output');
  const changes = diffWorkspace(remote, baseline);
  const originalRename = fs.renameSync;
  let failed = false;
  fs.renameSync = (from, to) => {
    if (!failed && String(to) === path.join(source, 'new/c.txt')) { failed = true; throw new Error('Injected write failure'); }
    originalRename(from, to);
  };
  try { assert.throws(() => applyWorkspaceChanges(source, baseline, changes), /Injected write failure/); }
  finally { fs.renameSync = originalRename; }
  assert.equal(failed, true);
  assert.equal(fs.readFileSync(path.join(source, 'a.txt'), 'utf8'), 'a before');
  assert.equal(fs.readFileSync(path.join(source, 'b.txt'), 'utf8'), 'b before');
  assert.equal(fs.existsSync(path.join(source, 'new')), false);
  assert.equal(captureWorkspace(source).hash, baseline.hash);
});

test('materialization refuses existing source and invalid snapshots without changing content', (t) => {
  const { source, remote } = fixture(t);
  write(source, 'a.txt', 'source');
  const snapshot = captureWorkspace(source);
  assert.throws(() => materializeWorkspace(source, snapshot), /empty workspace/);
  assert.equal(fs.readFileSync(path.join(source, 'a.txt'), 'utf8'), 'source');
  assert.throws(() => materializeWorkspace(remote, poisoned(snapshot, '../escape')), /Invalid workspace path/);
  assert.equal(fs.existsSync(remote), false);
});

test('file hashes address content bytes, and snapshot identity includes executable mode', (t) => {
  const { source, remote } = fixture(t);
  write(source, 'script.sh', '#!/bin/sh\necho test\n');
  if (process.platform === 'win32') {
    git(source, 'init');
    git(source, 'add', 'script.sh');
    const before = captureWorkspace(source);
    git(source, 'update-index', '--chmod=+x', '--', 'script.sh');
    const after = captureWorkspace(source);
    assert.equal(after.files[0]!.executable, true);
    assert.equal(before.files[0]!.hash, after.files[0]!.hash);
    assert.notEqual(before.hash, after.hash);
    materializeWorkspace(remote, after);
    assert.deepEqual(diffWorkspace(remote, after), []);
  } else {
    fs.chmodSync(path.join(source, 'script.sh'), 0o644);
    const before = captureWorkspace(source);
    materializeWorkspace(remote, before);
    fs.chmodSync(path.join(remote, 'script.sh'), 0o755);
    const changes = diffWorkspace(remote, before);
    assert.equal(changes.length, 1);
    assert.equal(changes[0]!.file!.executable, true);
    assert.equal(changes[0]!.beforeHash, changes[0]!.file!.hash);
    applyWorkspaceChanges(source, before, changes);
    assert(fs.statSync(path.join(source, 'script.sh')).mode & 0o111);
    assert.notEqual(captureWorkspace(source).hash, before.hash);
  }
  assert.equal(captureWorkspace(source).files[0]!.hash, createHash('sha256').update(fs.readFileSync(path.join(source, 'script.sh'))).digest('hex'));
});
