import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import { cleanupWorktree, inspectCleanup } from '../src/cli/cleanupWorktree';
import { runGit } from '../src/git/commit';

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-cleanup-'));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const git = (args: string[]) => runGit(args, { cwd: repo });
  git(['init']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Fixture']);
  git(['-c', 'core.hooksPath=', 'commit', '--allow-empty', '-m', 'fixture']);
  const target = path.join(root, 'nomi-idea-demo');
  t.after(() => {
    assert.equal(fs.realpathSync(path.dirname(root)), fs.realpathSync(os.tmpdir()));
    assert(path.basename(root).startsWith('nomi-cleanup-'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { repo, target, root, git };
}

test('preview preserves a clean worktree; apply removes only checkout and retains branch', (t) => {
  const { repo, target, git } = fixture(t);
  git(['worktree', 'add', '-b', 'auto/idea-demo', target]);
  assert.equal(cleanupWorktree(repo, 'demo').state, 'registered');
  assert(fs.existsSync(target));
  assert.equal(cleanupWorktree(repo, 'demo', { apply: true }).deleted, true);
  assert(!fs.existsSync(target));
  git(['rev-parse', '--verify', 'refs/heads/auto/idea-demo']);
  assert.equal(cleanupWorktree(repo, 'demo', { apply: true }).state, 'absent');
});

test('dirty and locked worktrees are refused', (t) => {
  const { repo, target, git } = fixture(t);
  git(['worktree', 'add', '-b', 'auto/idea-demo', target]);
  fs.writeFileSync(path.join(target, 'unsaved.txt'), 'user work');
  assert.throws(() => cleanupWorktree(repo, 'demo', { apply: true }), /changes/);
  assert.equal(fs.readFileSync(path.join(target, 'unsaved.txt'), 'utf8'), 'user work');
  runGit(['add', 'unsaved.txt'], { cwd: target });
  assert.throws(() => cleanupWorktree(repo, 'demo', { apply: true }), /changes/);
  git(['worktree', 'lock', target]);
  assert.throws(() => inspectCleanup(repo, 'demo'), /locked/);
});

test('residual cleanup requires explicit opt-in and does not follow nested junctions', (t) => {
  const { repo, target, root } = fixture(t);
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'leftover'), 'build');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'keep'), 'keep');
  fs.symlinkSync(outside, path.join(target, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(cleanupWorktree(repo, 'demo').state, 'residual');
  assert.throws(() => cleanupWorktree(repo, 'demo', { apply: true }), /--residual/);
  cleanupWorktree(repo, 'demo', { apply: true, residual: true });
  assert.equal(fs.readFileSync(path.join(outside, 'keep'), 'utf8'), 'keep');
});

test('rejects traversal, target junctions, foreign repositories and wrong branches', (t) => {
  const { repo, target, root, git } = fixture(t);
  for (const id of ['../repo', '.', 'demo/../repo', 'C:\\repo', '']) assert.throws(() => inspectCleanup(repo, id), /Invalid/);
  fs.symlinkSync(repo, target, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => cleanupWorktree(repo, 'demo', { apply: true, residual: true }), /link/);
  fs.unlinkSync(target);
  fs.mkdirSync(target);
  fs.mkdirSync(path.join(target, '.git'));
  assert.throws(() => inspectCleanup(repo, 'demo'), /contains .git/);
  fs.rmdirSync(path.join(target, '.git'));
  fs.rmdirSync(target);
  git(['worktree', 'add', '-b', 'other', target]);
  assert.throws(() => inspectCleanup(repo, 'demo'), /branch/);
  assert.throws(() => inspectCleanup(target, 'demo'), /main worktree/);
  assert(fs.existsSync(root));
});
