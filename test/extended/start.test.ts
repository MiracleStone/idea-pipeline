import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { runCli } from '../../src/cli';
import { runStage } from '../../src/stageRunner';
import { inspectIdeaClaims } from '../../src/fs/claimIdea';
import { IDEAS_IN_PROGRESS, IDEAS_OPEN, REPO_ROOT } from '../../src/fs/paths';
import { listOpenIdeas, pickNextIdea } from '../../src/fs/pickIdea';
import { runGit } from '../../src/git/commit';
import { serializeIdea } from '../../src/schema/ideaSchema';

function git(args: string[], cwd = REPO_ROOT): string {
  return runGit(args, { cwd }).stdout;
}

function writePlan(id: string): string {
  fs.mkdirSync(IDEAS_OPEN, { recursive: true });
  const target = path.join(IDEAS_OPEN, `${id}.md`);
  fs.writeFileSync(target, serializeIdea({
    frontmatter: { id, title: `Start ${id}`, type: 'plan' },
    body: '# Idea\n\nFixture.\n\n## Verification\n\n- starts in progress.\n',
  }));
  return target;
}

test('start supports parallel branch claims and ordinary Git worktrees without consuming unrelated source changes', async () => {
  const currentId = `start-current-${process.pid}`;
  const worktreeId = `start-worktree-${process.pid}`;
  const taskAId = `start-task-a-${process.pid}`;
  const taskBId = `start-task-b-${process.pid}`;
  const cliTaskId = `start-task-cli-${process.pid}`;
  const publishId = `start-publish-${process.pid}`;
  const publishFailureId = `zz-start-publish-failure-${process.pid}`;
  const publishWorktreeFailureId = `zz-start-publish-worktree-failure-${process.pid}`;
  const dirtyIdeaId = `zz-start-dirty-${process.pid}`;
  const worktreePath = path.resolve(REPO_ROOT, '..', `nomi-idea-${worktreeId}`);
  const publishFailureWorktreePath = path.resolve(REPO_ROOT, '..', `nomi-idea-${publishWorktreeFailureId}`);
  const origin = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-start-origin-'));
  try {
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 'fixture@example.com']);
    git(['config', 'user.name', 'Nomi Fixture']);

    writePlan(currentId);
    writePlan(worktreeId);
    writePlan(taskAId);
    writePlan(taskBId);
    writePlan(cliTaskId);
    writePlan(publishId);
    writePlan(publishFailureId);
    writePlan(publishWorktreeFailureId);
    const dirtyIdeaPath = writePlan(dirtyIdeaId);
    fs.writeFileSync(path.join(REPO_ROOT, 'shared.txt'), 'committed');
    git(['add', '-A']);
    git(['commit', '-m', 'idea: add start fixtures']);

    const current = await runStage('start', [currentId, '--current']);
    assert.equal(fs.existsSync(path.join(IDEAS_OPEN, `${currentId}.md`)), false);
    assert.equal(fs.existsSync(path.join(IDEAS_IN_PROGRESS, currentId, `${currentId}.md`)), true);
    assert.equal(current.worktreePath, undefined);

    git(['add', '-A']);
    git(['commit', '-m', 'idea: claim current fixture']);
    git(['init', '--bare', origin]);
    git(['remote', 'add', 'origin', origin]);
    git(['push', '-u', 'origin', 'main']);

    fs.writeFileSync(path.join(REPO_ROOT, 'shared.txt'), 'uncommitted source change');
    fs.appendFileSync(dirtyIdeaPath, '\nUncommitted plan edit.\n');
    const worktreeCountBeforeClaims = git(['worktree', 'list', '--porcelain']).match(/^worktree /gm)?.length;

    await assert.rejects(
      runStage('start', [dirtyIdeaId, '--claim-only', '--json']),
      /idea has uncommitted changes/,
    );

    const taskA = await runStage('start', [taskAId, '--claim-only', '--json']);
    assert.equal(taskA.startLocation, 'claim-only');
    assert.equal(taskA.branch, `auto/idea-${taskAId}`);
    assert.equal(taskA.worktreePath, undefined);
    assert.equal(taskA.ideaPath, undefined);
    assert.equal(taskA.ideaRelativePath, path.join('ideas', 'in-progress', taskAId, `${taskAId}.md`));
    assert.equal(taskA.handoff?.kind, 'claim-only');
    assert.equal(taskA.handoff?.implementationMode, 'current-agent');
    assert.equal(taskA.handoff?.startingBranch, `auto/idea-${taskAId}`);
    assert.equal(taskA.handoff?.worktreePath, undefined);
    assert.equal(taskA.handoff?.sourceWorkingTree.branch, 'main');
    assert.match(taskA.handoff?.sourceWorkingTree.head ?? '', /^[0-9a-f]{40,64}$/);
    assert.equal(taskA.handoff?.sourceWorkingTree.dirty, true);
    assert.equal(taskA.handoff?.sourceWorkingTree.changesIncluded, false);
    assert.deepEqual(
      new Set(taskA.handoff?.sourceWorkingTree.changedPaths),
      new Set([`ideas/open/${dirtyIdeaId}.md`, 'shared.txt']),
    );
    assert.equal(
      git(['worktree', 'list', '--porcelain']).match(/^worktree /gm)?.length,
      worktreeCountBeforeClaims,
    );
    assert.equal(fs.readFileSync(path.join(REPO_ROOT, 'shared.txt'), 'utf8'), 'uncommitted source change');
    assert.equal(
      git(['cat-file', '-e', `${taskA.branch}:ideas/in-progress/${taskAId}/${taskAId}.md`]),
      '',
    );

    const taskB = await runStage('start', [taskBId, '--claim-only', '--json']);
    assert.equal(taskB.branch, `auto/idea-${taskBId}`);

    const jsonLines: string[] = [];
    const originalConsoleLog = console.log;
    let cliExitCode: number | undefined;
    try {
      console.log = (...values: unknown[]) => { jsonLines.push(values.map(String).join(' ')); };
      cliExitCode = await runCli(['start', cliTaskId, '--claim-only', '--json']);
    } finally {
      console.log = originalConsoleLog;
    }
    assert.equal(cliExitCode, 0);
    const cliManifest = JSON.parse(jsonLines.join('\n')) as {
      location: string;
      branch: string;
      handoff: { kind: string; startingBranch: string; implementationMode: string };
    };
    assert.equal(cliManifest.location, 'claim-only');
    assert.equal(cliManifest.branch, `auto/idea-${cliTaskId}`);
    assert.equal(cliManifest.handoff.kind, 'claim-only');
    assert.equal(cliManifest.handoff.startingBranch, `auto/idea-${cliTaskId}`);
    assert.equal(cliManifest.handoff.implementationMode, 'current-agent');

    const published = await runStage('start', [publishId, '--claim-only', '--publish-claim', '--json']);
    assert.equal(published.handoff?.claimPublished, true);
    assert.match(
      git(['ls-remote', '--heads', 'origin', `auto/idea-${publishId}`]),
      new RegExp(`refs/heads/auto/idea-${publishId}$`),
    );
    assert.equal(
      git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', `auto/idea-${publishId}@{upstream}`]),
      `origin/auto/idea-${publishId}`,
    );
    git(['branch', '-D', `auto/idea-${publishId}`]);
    await assert.rejects(
      runStage('start', [publishId, '--claim-only', '--publish-claim', '--json']),
      /remote branch .* already exists/,
    );

    git(['remote', 'set-url', 'origin', path.join(origin, 'missing.git')]);
    await assert.rejects(
      runStage('start', [publishFailureId, '--claim-only', '--publish-claim', '--json']),
      /could not publish claim/,
    );
    assert.equal(
      runGit(['rev-parse', '--verify', `auto/idea-${publishFailureId}`], { cwd: REPO_ROOT, allowFail: true }).exitCode,
      128,
    );
    git(['remote', 'set-url', 'origin', origin]);

    fs.mkdirSync(publishFailureWorktreePath, { recursive: true });
    await assert.rejects(
      runStage('start', [publishWorktreeFailureId, '--worktree', '--publish-claim', '--json']),
      /worktree already exists/,
    );
    assert.equal(git(['ls-remote', '--heads', 'origin', `auto/idea-${publishWorktreeFailureId}`]), '');
    assert.equal(
      runGit(['rev-parse', '--verify', `auto/idea-${publishWorktreeFailureId}`], { cwd: REPO_ROOT, allowFail: true }).exitCode,
      128,
    );
    assert.equal(
      runGit(['config', '--get', `branch.auto/idea-${publishWorktreeFailureId}.remote`], { cwd: REPO_ROOT, allowFail: true }).exitCode,
      1,
    );
    fs.rmSync(publishFailureWorktreePath, { recursive: true, force: true });

    const claims = inspectIdeaClaims(listOpenIdeas());
    assert.equal(claims.get(taskAId)?.claimed, true);
    assert.equal(claims.get(taskBId)?.claimed, true);
    assert.equal(claims.get(publishId)?.local, false);
    assert.equal(claims.get(publishId)?.remote, true);
    assert.equal(claims.get(publishId)?.claimed, true);
    assert.equal(pickNextIdea()?.parsed.frontmatter.id, worktreeId);
    await assert.rejects(
      runStage('start', [taskAId, '--claim-only', '--json']),
      /local branch .* already exists/,
    );

    const isolated = await runStage('start', [worktreeId, '--worktree']);
    assert.equal(isolated.worktreePath, worktreePath);
    assert.equal(isolated.handoff?.kind, 'worktree');
    assert.equal(isolated.handoff?.worktreePath, worktreePath);
    assert.equal(fs.existsSync(worktreePath), true);
    assert.equal(fs.existsSync(path.join(worktreePath, 'ideas', 'open', `${worktreeId}.md`)), false);
    assert.equal(fs.existsSync(path.join(worktreePath, 'ideas', 'in-progress', worktreeId, `${worktreeId}.md`)), true);
    assert.equal(git(['log', '-1', '--format=%s'], worktreePath), `idea: start ${worktreeId}`);
    assert.equal(fs.readFileSync(path.join(worktreePath, 'shared.txt'), 'utf8'), 'committed');
    assert.equal(git(['cat-file', '-e', `HEAD:ideas/in-progress/${worktreeId}/${worktreeId}.md`], worktreePath), '');
    assert.throws(
      () => git(['cat-file', '-e', `HEAD^:ideas/in-progress/${worktreeId}/${worktreeId}.md`], worktreePath),
      /failed/,
    );
  } finally {
    runGit(['worktree', 'remove', '--force', worktreePath], { cwd: REPO_ROOT, allowFail: true });
    runGit(['branch', '-D', `auto/idea-${worktreeId}`], { cwd: REPO_ROOT, allowFail: true });
    runGit(['branch', '-D', `auto/idea-${taskAId}`], { cwd: REPO_ROOT, allowFail: true });
    runGit(['branch', '-D', `auto/idea-${taskBId}`], { cwd: REPO_ROOT, allowFail: true });
    runGit(['branch', '-D', `auto/idea-${cliTaskId}`], { cwd: REPO_ROOT, allowFail: true });
    runGit(['branch', '-D', `auto/idea-${publishId}`], { cwd: REPO_ROOT, allowFail: true });
    runGit(['branch', '-D', `auto/idea-${publishFailureId}`], { cwd: REPO_ROOT, allowFail: true });
    runGit(['branch', '-D', `auto/idea-${publishWorktreeFailureId}`], { cwd: REPO_ROOT, allowFail: true });
    fs.rmSync(worktreePath, { recursive: true, force: true });
    fs.rmSync(publishFailureWorktreePath, { recursive: true, force: true });
    runGit(['remote', 'remove', 'origin'], { cwd: REPO_ROOT, allowFail: true });
    fs.rmSync(origin, { recursive: true, force: true });
  }
});
