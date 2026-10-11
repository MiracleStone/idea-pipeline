import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { REPOSITORY_LOCAL_GIT_ENV, runGit } from '../src/git/commit';

test('test bootstrap removes repository-local Git hook variables', () => {
  for (const key of REPOSITORY_LOCAL_GIT_ENV) {
    assert.equal(process.env[key], undefined, `${key} should not leak into fixture tests`);
  }
});

test('runGit isolates worktrees from repository-local hook environment', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-git-env-repo-'));
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-git-env-worktree-'));
  fs.rmSync(worktree, { recursive: true, force: true });
  const previousIndexFile = process.env.GIT_INDEX_FILE;

  try {
    runGit(['init', '-b', 'main'], { cwd: repo });
    runGit(['config', 'user.email', 'fixture@example.com'], { cwd: repo });
    runGit(['config', 'user.name', 'Nomi Fixture'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'fixture.txt'), 'fixture');
    runGit(['add', 'fixture.txt'], { cwd: repo });
    runGit(['commit', '-m', 'chore: initialize fixture'], { cwd: repo });

    process.env.GIT_INDEX_FILE = '.git/index';
    runGit(['worktree', 'add', '-b', 'fixture-worktree', worktree], { cwd: repo });

    assert.equal(fs.readFileSync(path.join(worktree, 'fixture.txt'), 'utf8'), 'fixture');
  } finally {
    if (previousIndexFile === undefined) {
      delete process.env.GIT_INDEX_FILE;
    } else {
      process.env.GIT_INDEX_FILE = previousIndexFile;
    }
    runGit(['worktree', 'remove', '--force', worktree], { cwd: repo, allowFail: true });
    fs.rmSync(worktree, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('runGit does not leak the pipeline repository root into Git hooks', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-git-hook-env-repo-'));
  const previousRepoRoot = process.env.NOMI_IDEA_PIPELINE_REPO_ROOT;

  try {
    runGit(['init', '-b', 'main'], { cwd: repo });
    runGit(['config', 'user.email', 'fixture@example.com'], { cwd: repo });
    runGit(['config', 'user.name', 'Nomi Fixture'], { cwd: repo });

    const hooksDir = path.join(repo, '.git', 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    const hookPath = path.join(hooksDir, 'pre-commit');
    fs.writeFileSync(
      hookPath,
      '#!/bin/sh\n[ -z "$NOMI_IDEA_PIPELINE_REPO_ROOT" ]\n',
      { mode: 0o755 },
    );
    fs.chmodSync(hookPath, 0o755);

    fs.writeFileSync(path.join(repo, 'fixture.txt'), 'fixture');
    runGit(['add', 'fixture.txt'], { cwd: repo });
    process.env.NOMI_IDEA_PIPELINE_REPO_ROOT = path.join(repo, 'real-repository');

    runGit(['commit', '-m', 'chore: verify hook environment'], { cwd: repo });
  } finally {
    if (previousRepoRoot === undefined) {
      delete process.env.NOMI_IDEA_PIPELINE_REPO_ROOT;
    } else {
      process.env.NOMI_IDEA_PIPELINE_REPO_ROOT = previousRepoRoot;
    }
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
