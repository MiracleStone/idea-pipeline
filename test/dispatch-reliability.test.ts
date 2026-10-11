import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { test } from 'node:test';
import { runStage } from '../src/stageRunner';
import { IDEAS_OPEN } from '../src/fs/paths';
import { parseIdea, serializeIdea } from '../src/schema/ideaSchema';
import type { DispatchDependencies } from '../src/cli/dispatchRun';

for (const failure of ['agent', 'validation', 'commit', 'push', 'pr', 'cancel', 'none'] as const) {
  test(`dispatch ${failure}: preserve artifacts and report the precise delivery state`, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-effects-'));
    const cwd = path.join(root, 'worktree'), gitDir = path.join(root, 'git-metadata');
    const id = `reliability-${failure}`;
    const source = path.join(IDEAS_OPEN, `${id}.md`);
    fs.mkdirSync(IDEAS_OPEN, { recursive: true });
    const original = serializeIdea({ frontmatter: { id, title: 'Reliability fixture', type: 'plan', max_attempts: 1 }, body: '# Safe fixture\n' });
    fs.writeFileSync(source, original);
    const calls: string[][] = [];
    const dependencies: Partial<DispatchDependencies> = {
      git: (args) => {
        calls.push(args);
        const stdout = args[0] === 'remote' ? 'https://example.test/repository.git'
          : args.includes('--absolute-git-dir') ? gitDir : 'a'.repeat(40);
        const ok = !(failure === 'push' && args[0] === 'push');
        return { ok, stdout: ok ? stdout : '', stderr: ok ? '' : 'fixture push rejected', exitCode: ok ? 0 : 1 };
      },
      createWorktree: () => {
        const relative = `ideas/in-progress/${id}/${id}.md`;
        fs.mkdirSync(path.dirname(path.join(cwd, relative)), { recursive: true });
        fs.writeFileSync(path.join(cwd, relative), original);
        return { ideaId: id, title: 'Fixture', location: 'worktree', ideaRelativePath: relative, worktreePath: cwd };
      },
      setupWorktree: () => {},
      runAgent: async () => {
        fs.writeFileSync(path.join(cwd, 'implementation.txt'), 'valuable implementation');
        fs.writeFileSync(path.join(cwd, 'untracked-evidence.txt'), 'evidence');
        if (failure === 'agent') throw new Error('agent interrupted');
        return { ok: true, validation: null, agentSummary: 'fixture complete' };
      },
      validate: async () => failure === 'validation'
        ? { name: 'validate', command: 'fixture', ok: false, exitCode: 1, durationMs: 1, output: 'fixture validation failed' } : null,
      commit: () => { if (failure === 'commit') throw new Error('commit hook failed'); return true; },
      ensurePullRequest: async () => {
        if (failure === 'pr') throw new Error('fixture PR denied');
        if (failure === 'cancel') process.emit('SIGINT');
        return 'https://example.test/pull/3';
      },
    };
    try {
      const result = await runStage('dispatch', ['--pick', id, '--agent', 'mock'], { dispatch: dependencies });
      assert.equal(result.exitCode, { agent: 1, validation: 2, commit: 1, push: 3, pr: 4, cancel: 130, none: 0 }[failure]);
      assert.equal(result.delivery?.delivery, { agent: 'pending', validation: 'pending', commit: 'implemented', push: 'committed', pr: 'pushed', cancel: 'awaiting-review', none: 'awaiting-review' }[failure]);
      assert.equal(fs.readFileSync(source, 'utf8'), original);
      assert.equal(fs.readFileSync(path.join(cwd, 'implementation.txt'), 'utf8'), 'valuable implementation');
      assert.equal(fs.readFileSync(path.join(cwd, 'untracked-evidence.txt'), 'utf8'), 'evidence');
      assert.ok(result.delivery?.receipt);
      const receipt = JSON.parse(fs.readFileSync(result.delivery!.receipt!, 'utf8'));
      assert.equal(receipt.code, result.exitCode);
      assert.equal(receipt.worktreePath, cwd);
      assert.equal(calls.some((args) => ['reset', 'clean', 'checkout', 'worktree', 'branch', 'update-ref'].includes(args[0]!)), false);
      assert.equal(calls.some((args) => args[0] === 'push' && args.some((arg) => arg.startsWith(':'))), false);
      if (!['agent', 'validation'].includes(failure)) {
        assert.equal(parseIdea(fs.readFileSync(path.join(cwd, 'ideas/in-progress', id, `${id}.md`), 'utf8')).frontmatter.result?.status, 'implemented');
      }
      if (failure === 'none') assert.equal(receipt.pr, 'https://example.test/pull/3');
    } finally {
      fs.rmSync(source, { force: true });
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}
