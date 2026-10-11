import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

import { runStage } from '../../src/stageRunner';
import { IDEAS_DONE, IDEAS_IN_PROGRESS, IDEAS_OPEN, REPO_ROOT } from '../../src/fs/paths';
import { runGit } from '../../src/git/commit';
import { parseIdea, serializeIdea } from '../../src/schema/ideaSchema';

function run(command: string, args: string[], cwd = REPO_ROOT): string {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    shell: process.platform === 'win32' && command.endsWith('.cmd'),
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed:\n${result.stdout}\n${result.stderr}`);
  return result.stdout.trim();
}

function git(args: string[], cwd = REPO_ROOT): string {
  return runGit(args, { cwd }).stdout;
}

function writePlan(id: string, title: string): string {
  fs.mkdirSync(IDEAS_OPEN, { recursive: true });
  const target = path.join(IDEAS_OPEN, `${id}.md`);
  fs.writeFileSync(target, serializeIdea({
    frontmatter: { id, title, type: 'plan', priority: 2, max_attempts: 2, allow_pr: true },
    body: '# Idea\n\nChange only apps/gateway/**.\n\n## Why\n\nExercise monorepo-root dispatch.\n\n## Verification\n\n### Automated (must pass)\n\n- validate from the monorepo root.\n',
  }));
  return target;
}

test('four stages persist through filesystem and git boundaries', { timeout: 180_000 }, async () => {
  const origin = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-pipeline-origin-'));
  const unique = `${process.pid}-${Date.now()}`;
  const dispatchId = `fixture-gateway-${unique}`;
  const doneId = `fixture-done-${unique}`;
  const dispatchWorktree = path.resolve(REPO_ROOT, '..', `nomi-idea-${dispatchId}`);
  try {
    fs.mkdirSync(IDEAS_OPEN, { recursive: true });
    fs.writeFileSync(path.join(REPO_ROOT, 'package.json'), JSON.stringify({
      private: true,
      scripts: {
        gen: 'node -e "process.exit(0)"',
        validate: 'node -e "process.exit(0)"',
      },
    }));
    fs.mkdirSync(path.join(REPO_ROOT, 'apps', 'gateway'), { recursive: true });
    fs.writeFileSync(path.join(REPO_ROOT, 'apps', 'gateway', 'marker.txt'), 'gateway fixture');
    run(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund']);
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 'fixture@example.com']);
    git(['config', 'user.name', 'Nomi Fixture']);
    git(['add', '-A']);
    git(['commit', '-m', 'chore: initialize fixture']);
    git(['init', '--bare', origin]);
    git(['remote', 'add', 'origin', origin]);
    git(['push', '-u', 'origin', 'main']);

    const author = await runStage('author', ['Fixture author boundary', '--agent', 'mock']);
    assert.ok(author.ideaPath);
    assert.equal(parseIdea(fs.readFileSync(author.ideaPath!, 'utf8')).frontmatter.type, 'spark');
    assert.equal(git(['worktree', 'list', '--porcelain']).match(/^worktree /gm)?.length, 1);

    await runStage('elevate', [author.ideaPath!, '--agent', 'mock', '--refine-model', 'mock', '--execute-model', 'mock']);
    assert.equal(parseIdea(fs.readFileSync(author.ideaPath!, 'utf8')).frontmatter.type, 'plan');
    assert.equal(git(['branch', '--show-current']), 'main');
    assert.equal(git(['worktree', 'list', '--porcelain']).match(/^worktree /gm)?.length, 1);

    writePlan(dispatchId, 'Gateway-only fixture');
    git(['add', 'ideas/open']);
    git(['commit', '-m', 'idea: add fixture plans']);
    git(['push', 'origin', 'main']);

    process.env.NOMI_IDEA_PIPELINE_VALIDATE_COMMAND =
      'node -e "require(\'node:fs\').writeFileSync(\'validate-cwd.txt\', process.cwd())"';
    const dispatch = await runStage('dispatch', ['--pick', dispatchId, '--agent', 'mock'], {
      dispatch: { ensurePullRequest: async () => 'https://example.test/pull/1', baseBranch: 'main' },
    });
    assert.equal(dispatch.exitCode, 0);
    assert.equal(fs.existsSync(dispatchWorktree), true);
    const dispatchedIdeaPath = path.join(dispatchWorktree, 'ideas', 'in-progress', dispatchId, `${dispatchId}.md`);
    assert.equal(fs.existsSync(dispatchedIdeaPath), true);
    assert.equal(parseIdea(fs.readFileSync(dispatchedIdeaPath, 'utf8')).frontmatter.result?.status, 'implemented');
    assert.equal(dispatch.delivery?.delivery, 'awaiting-review');
    assert.equal(
      git(['log', '-2', '--format=%s'], dispatchWorktree).split(/\r?\n/)[1],
      `idea: start ${dispatchId}`,
    );
    // The validate command records `process.cwd()`, which on macOS resolves to
    // the canonical path (e.g. /private/var/... when /var is a symlink). Compare
    // against the realpath so the assertion is symlink-agnostic.
    assert.equal(
      fs.readFileSync(path.join(dispatchWorktree, 'validate-cwd.txt'), 'utf8'),
      fs.realpathSync(dispatchWorktree),
    );
    assert.equal(fs.existsSync(path.join(dispatchWorktree, 'apps', 'gateway', 'marker.txt')), true);
    assert.equal(fs.existsSync(path.join(IDEAS_DONE, dispatchId)), false);
    assert.equal(fs.existsSync(path.join(IDEAS_IN_PROGRESS, `${dispatchId}.log`)), true);

    const doneDir = path.join(IDEAS_IN_PROGRESS, doneId);
    fs.mkdirSync(doneDir, { recursive: true });
    fs.writeFileSync(path.join(doneDir, `${doneId}.md`), serializeIdea({
      frontmatter: { id: doneId, title: 'Done fixture', type: 'plan' },
      body: '# Idea\n\nFixture.\n',
    }));
    git(['add', `ideas/in-progress/${doneId}`]);
    git(['commit', '-m', 'chore: stage done fixture']);

    await assert.rejects(runStage('done', ['missing-fixture', '--no-merge', '--no-push']));
    await assert.rejects(runStage('done', [doneId, '--no-merge', '--no-push']), /no longer falls back/);
    assert.equal(fs.existsSync(path.join(doneDir, `${doneId}.md`)), true);
    assert.equal(fs.existsSync(path.join(IDEAS_DONE, doneId)), false);
  } finally {
    runGit(['worktree', 'remove', '--force', dispatchWorktree], { cwd: REPO_ROOT, allowFail: true });
    runGit(['branch', '-D', `auto/idea-${dispatchId}`], { cwd: REPO_ROOT, allowFail: true });
    fs.rmSync(dispatchWorktree, { recursive: true, force: true });
    fs.rmSync(origin, { recursive: true, force: true });
  }
});
