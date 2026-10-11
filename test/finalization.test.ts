import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runDoneCli, type DoneDependencies, type GhPr } from '../src/cli/ideaDone';
import { assertSafeOrigin, isWorkingTreeClean, runGit } from '../src/git/commit';
import { serializeIdea } from '../src/schema/ideaSchema';

function fixture() {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-finalize-')));
  const repo = path.join(directory, 'source'), origin = path.join(directory, 'origin.git'), worktree = path.join(directory, 'idea');
  fs.mkdirSync(repo);
  const git = (args: string[], cwd = repo) => runGit(args, { cwd }).stdout;
  git(['init', '-b', 'master']);
  git(['config', 'user.name', 'Local Fixture']);
  git(['config', 'user.email', 'fixture@example.test']);
  git(['config', 'core.hooksPath', path.join(directory, 'empty-hooks')]);
  const id = 'fixture-finalize', branch = `auto/idea-${id}`;
  const idea = path.join(repo, 'ideas/in-progress', id, `${id}.md`);
  fs.mkdirSync(path.dirname(idea), { recursive: true });
  fs.writeFileSync(idea, serializeIdea({ frontmatter: { id, type: 'plan', title: 'Finalize fixture', result: {
    status: 'implemented', branch, pr: null, attempts: 1, durationMs: 1, startedAt: '2026-01-01', finishedAt: '2026-01-01',
  } }, body: '# Fixture\n' }));
  fs.writeFileSync(path.join(repo, 'source.txt'), 'base');
  git(['add', '.']); git(['commit', '-m', 'chore: seed local fixture']);
  git(['init', '--bare', origin]); git(['remote', 'add', 'origin', origin]); git(['push', 'origin', 'master']);
  git(['worktree', 'add', '-b', branch, worktree]);
  fs.writeFileSync(path.join(worktree, 'source.txt'), 'implementation');
  git(['add', '.'], worktree); git(['commit', '-m', 'feat: fixture implementation'], worktree);
  git(['push', 'origin', branch], worktree);
  // Advance only the disposable bare target. The real source checkout stays put.
  const latest = git(['commit-tree', 'origin/master^{tree}', '-p', 'origin/master', '-m', 'chore: target advanced']);
  git(['push', 'origin', `${latest}:refs/heads/master`]);
  fs.writeFileSync(path.join(repo, 'source.txt'), 'user staged edit'); git(['add', 'source.txt']);
  fs.writeFileSync(path.join(repo, 'user-note.txt'), 'untracked user data');
  const sourceHead = git(['rev-parse', 'HEAD']), sourceIndex = git(['write-tree']);
  const commands: { args: string[]; cwd: string }[] = [], github: string[][] = [];
  let state: 'OPEN' | 'MERGED' = 'OPEN';
  const pr = (): GhPr => ({ number: 17, state, baseRefName: 'master', title: 'feat: fixture', body: '- Fixture changes',
    headRefName: branch, headRefOid: git(['rev-parse', `refs/heads/${branch}`], origin), url: 'https://example.test/pull/17' });
  const deps: DoneDependencies = {
    repoRoot: repo, baseBranch: 'master',
    git: (args, opts) => { commands.push({ args, cwd: opts!.cwd }); return runGit(args, opts); },
    gh: (args) => {
      github.push(args);
      if (args[1] === 'merge') {
        assert.equal(args[args.indexOf('--match-head-commit') + 1], pr().headRefOid);
        state = 'MERGED';
        git(['update-ref', 'refs/heads/master', pr().headRefOid!], origin);
        return { status: 0, stdout: '', stderr: '' };
      }
      if (args.includes('files')) return { status: 0, stdout: JSON.stringify({ files: [{ path: `ideas/done/${id}/${id}.md` }] }), stderr: '' };
      return { status: 0, stdout: JSON.stringify(args[1] === 'list' ? [pr()] : pr()), stderr: '' };
    },
    validate: async (cwd, base) => {
      commands.push({ args: ['fixture-validation', base], cwd });
      assert.equal(cwd, worktree); assert.equal(base, 'origin/master');
      assert.equal(git(['rev-parse', base], cwd), latest);
      assert.equal(git(['merge-base', 'HEAD', base], cwd), latest);
      assert.equal(fs.existsSync(path.join(cwd, 'ideas/done', id, `${id}.md`)), true);
    },
    assertUnused: () => {},
  };
  return { id, branch, repo, origin, worktree, git, deps, commands, github,
    verifySource: () => {
      assert.equal(git(['rev-parse', 'HEAD']), sourceHead); assert.equal(git(['write-tree']), sourceIndex);
      assert.equal(fs.readFileSync(path.join(repo, 'source.txt'), 'utf8'), 'user staged edit');
      assert.equal(fs.readFileSync(path.join(repo, 'user-note.txt'), 'utf8'), 'untracked user data');
      assert.equal(commands.some(({ args, cwd }) => cwd === repo && ['add', 'commit', 'checkout', 'pull', 'rebase', 'reset'].includes(args[0]!)), false);
    },
    close: () => fs.rmSync(directory, { recursive: true, force: true }),
  };
}

test('done rebases and validates the final cumulative diff, publishes with lease, and pins squash without touching source checkout', async () => {
  const f = fixture();
  try {
    const result = await runDoneCli([f.id], f.deps);
    assert.equal(result.code, 0);
    const sequence = f.commands.map(({ args }) => args[0]);
    assert.ok(sequence.indexOf('rebase') < sequence.indexOf('fixture-validation'));
    assert.ok(sequence.indexOf('fixture-validation') < sequence.indexOf('push'));
    assert.ok(f.commands.find(({ args }) => args[0] === 'push')!.args.some((arg) => arg.startsWith('--force-with-lease=')));
    const staged = f.commands.filter(({ args }) => args[0] === 'add');
    assert.deepEqual(staged.map(({ args }) => args), [['add', '--', `ideas/in-progress/${f.id}`, `ideas/done/${f.id}`]]);
    assert.equal(f.github.filter((args) => args[1] === 'merge').length, 1);
    assert.equal(fs.existsSync(f.worktree), false);
    assert.equal(runGit(['show-ref', '--verify', `refs/heads/${f.branch}`], { cwd: f.origin, allowFail: true }).ok, false);
  } finally { f.verifySource(); f.close(); }
});

test('validation failure retains rebased work and retry uses its receipt before merging', async () => {
  const f = fixture();
  try {
    await assert.rejects(runDoneCli([f.id], { ...f.deps, validate: async () => { throw new Error('tests failed'); } }), /tests failed/);
    assert.equal(fs.existsSync(f.worktree), true);
    assert.equal(f.commands.some(({ args }) => args[0] === 'push' || args[0] === 'reset'), false);
    assert.equal(f.github.some((args) => args[1] === 'merge'), false);
    assert.equal((await runDoneCli([f.id], f.deps)).code, 0);
  } finally { f.verifySource(); f.close(); }
});

test('untracked files block done before promotion and any remote write', async () => {
  const f = fixture();
  try {
    fs.writeFileSync(path.join(f.worktree, 'valuable.txt'), 'preserve');
    assert.equal(isWorkingTreeClean(f.worktree), false);
    await assert.rejects(runDoneCli([f.id], f.deps), /untracked changes/);
    assert.equal(fs.existsSync(path.join(f.worktree, 'ideas/in-progress', f.id)), true);
    assert.equal(f.commands.some(({ args }) => args[0] === 'push'), false);
  } finally { f.verifySource(); f.close(); }
});

test('target advancement during validation retains branch and blocks push and merge', async () => {
  const f = fixture();
  try {
    await assert.rejects(runDoneCli([f.id], { ...f.deps, validate: async (cwd, base) => {
      await f.deps.validate(cwd, base);
      const next = f.git(['commit-tree', `${base}^{tree}`, '-p', base, '-m', 'chore: race'], cwd);
      f.git(['push', 'origin', `${next}:refs/heads/master`], cwd);
    } }), /target branch advanced/);
    assert.equal(f.commands.some(({ args }) => args[0] === 'push'), false);
    assert.equal(fs.existsSync(f.worktree), true);
  } finally { f.verifySource(); f.close(); }
});

test('merge success with active services is cleanup-pending and retry only cleans up', async () => {
  const f = fixture();
  try {
    const result = await runDoneCli([f.id], { ...f.deps, assertUnused: () => { throw new Error('service still running'); } });
    assert.equal(result.code, 5); assert.equal(result.status, 'merged-cleanup-pending');
    assert.equal(fs.existsSync(f.worktree), true);
    assert.equal((await runDoneCli([f.id], f.deps)).code, 0);
    assert.equal(f.github.filter((args) => args[1] === 'merge').length, 1);
  } finally { f.verifySource(); f.close(); }
});

test('origin accepts a dedicated local bare fixture but refuses another working repository', () => {
  const f = fixture();
  try {
    assert.doesNotThrow(() => assertSafeOrigin(f.worktree));
    f.git(['remote', 'set-url', '--push', 'origin', f.repo]);
    assert.throws(() => assertSafeOrigin(f.worktree), /local working repository/);
  } finally { f.close(); }
});

test('remote cleanup failure after checkout removal stays pending and is reconciled on retry', async () => {
  const f = fixture();
  try {
    const result = await runDoneCli([f.id], { ...f.deps, git: (args, opts) => {
      if (args[0] === 'push' && args.at(-1) === `:refs/heads/${f.branch}`) throw new Error('remote deletion denied');
      return f.deps.git(args, opts);
    } });
    assert.equal(result.code, 5); assert.equal(fs.existsSync(f.worktree), false);
    assert.equal((await runDoneCli([f.id], f.deps)).code, 0);
    assert.equal(f.github.filter((args) => args[1] === 'merge').length, 1);
    assert.equal(runGit(['show-ref', '--verify', `refs/heads/${f.branch}`], { cwd: f.origin, allowFail: true }).ok, false);
  } finally { f.verifySource(); f.close(); }
});
