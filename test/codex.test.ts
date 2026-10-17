import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildCodexArgs } from '../src/adapters/codex';

describe('codex adapter', () => {
  it('enables coordinator access only for an explicitly coordinated invocation', () => {
    assert.equal(buildCodexArgs({ repoRoot: '/snapshot' }).includes('sandbox_workspace_write.network_access=true'), false);
    assert.equal(buildCodexArgs({ repoRoot: '/snapshot', env: { NOMI_AGENT_COORDINATION: '1' } }).includes('sandbox_workspace_write.network_access=true'), true);
  });
  it('runs non-interactively in the worktree and reads the prompt from stdin', () => {
    assert.deepEqual(buildCodexArgs({ repoRoot: 'C:\\repo\\worktree' }), [
      'exec',
      '--json',
      '--ephemeral',
      '--color',
      'never',
      '--sandbox',
      'workspace-write',
      '--cd',
      'C:\\repo\\worktree',
      '-',
    ]);
  });

  it('forwards an explicit model without requiring one', () => {
    const args = buildCodexArgs({ repoRoot: '/repo/worktree', model: 'gpt-5.4' });
    assert.equal(args[args.indexOf('--model') + 1], 'gpt-5.4');
  });

  it('permits a Git-free snapshot only when the caller declares an isolated workspace', () => {
    assert.equal(buildCodexArgs({ repoRoot: '/repo/worktree' }).includes('--skip-git-repo-check'), false);
    assert.equal(buildCodexArgs({ repoRoot: '/snapshot', isolatedWorkspace: false }).includes('--skip-git-repo-check'), false);
    assert.equal(buildCodexArgs({ repoRoot: '/snapshot', isolatedWorkspace: true }).includes('--skip-git-repo-check'), true);
  });

  it('pins subscription-only invocations to OpenAI and ChatGPT authentication', () => {
    const args = buildCodexArgs({ repoRoot: '/snapshot',
      env: { NOMI_IDEA_PIPELINE_SUBSCRIPTION_ONLY: '1' } });
    assert.deepEqual(args.slice(args.indexOf('-c'), -1), [
      '-c', 'model_provider="openai"', '-c', 'forced_login_method="chatgpt"',
    ]);
    assert.equal(buildCodexArgs({ repoRoot: '/snapshot', env: {} }).includes('-c'), false);
  });
});
