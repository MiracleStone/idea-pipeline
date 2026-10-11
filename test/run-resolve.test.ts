import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { getAgent, parseCli, resolveAgent, resolveModel } from '../src/cli/run';
import { parseIdea } from '../src/schema/ideaSchema';

describe('resolveAgent', () => {
  it('CLI explicit wins over everything', () => {
    assert.equal(resolveAgent({ cliAgent: 'opencode', frontmatterAgent: 'copilot', prefsAgent: 'copilot' }), 'opencode');
    assert.equal(resolveAgent({ cliAgent: 'copilot', frontmatterAgent: 'opencode', prefsAgent: 'opencode' }), 'copilot');
    assert.equal(resolveAgent({ cliAgent: 'codex', frontmatterAgent: 'opencode', prefsAgent: 'copilot' }), 'codex');
  });

  it('frontmatter wins when CLI is not given', () => {
    assert.equal(resolveAgent({ cliAgent: undefined, frontmatterAgent: 'opencode', prefsAgent: 'copilot' }), 'opencode');
  });

  it('prefs wins when neither CLI nor frontmatter is set', () => {
    assert.equal(resolveAgent({ cliAgent: undefined, frontmatterAgent: undefined, prefsAgent: 'opencode' }), 'opencode');
  });

  it('falls back to codex when nothing is set', () => {
    assert.equal(resolveAgent({ cliAgent: undefined, frontmatterAgent: undefined, prefsAgent: undefined }), 'codex');
  });

  it('--dry-run "mock" always wins, even if frontmatter says opencode', () => {
    // This is the exact bug the new design prevents: in the OLD design, the
    // CLI default was 'copilot' and the runner used a sentinel to decide
    // whether the CLI was "explicitly" set. With prefs/CLI no longer sharing
    // a default, --dry-run is a single-purpose explicit override.
    assert.equal(resolveAgent({ cliAgent: 'mock', frontmatterAgent: 'opencode', prefsAgent: 'opencode' }), 'mock');
  });

  it('preserves new built-ins and host-registered CLI ids through the resolution chain', () => {
    for (const agent of ['claude-code', 'pi', 'team-cli']) {
      assert.equal(parseCli(['--agent', agent]).agent, agent);
      assert.equal(resolveAgent({ cliAgent: agent, frontmatterAgent: 'codex', prefsAgent: 'copilot' }), agent);
      assert.equal(resolveAgent({ cliAgent: undefined, frontmatterAgent: agent, prefsAgent: 'codex' }), agent);
      assert.equal(resolveAgent({ cliAgent: undefined, frontmatterAgent: undefined, prefsAgent: agent }), agent);
      assert.equal(parseIdea(`---\nid: one\ntitle: One\nagent: ${agent}\n---\nBody`).frontmatter.agent, agent);
    }
  });

  it('validates configured defaults instead of treating a path or command as an agent id', () => {
    const previous = process.env.NOMI_IDEA_PIPELINE_DEFAULT_AGENT;
    try {
      process.env.NOMI_IDEA_PIPELINE_DEFAULT_AGENT = 'team-cli';
      assert.equal(resolveAgent({ cliAgent: undefined, frontmatterAgent: undefined, prefsAgent: undefined }), 'team-cli');
      process.env.NOMI_IDEA_PIPELINE_DEFAULT_AGENT = 'codex --exec';
      assert.throws(() => resolveAgent({ cliAgent: undefined, frontmatterAgent: undefined, prefsAgent: undefined }), /Invalid agent/);
      assert.throws(() => parseCli(['--agent', '../codex']), /Invalid --agent/);
      assert.throws(() => parseIdea('---\nid: one\ntitle: One\nagent: ../codex\n---\nBody'), /code-agent identifier/);
    } finally {
      if (previous === undefined) delete process.env.NOMI_IDEA_PIPELINE_DEFAULT_AGENT;
      else process.env.NOMI_IDEA_PIPELINE_DEFAULT_AGENT = previous;
    }
  });

  it('defers host registration until an invocation actually executes', async () => {
    const adapter = getAgent('not-installed-on-controller');
    assert.equal(adapter.id, 'not-installed-on-controller');
    await assert.rejects(adapter.run({ prompt: 'test', repoRoot: '.', timeoutMs: 10, attempt: 1, log: () => {} }), /Unknown|registered|configured/);
  });
});

describe('resolveModel', () => {
  it('CLI wins', () => {
    assert.equal(resolveModel({ cliModel: 'gpt-4.1', frontmatterModel: 'claude-sonnet-4-5', prefsModel: 'whatever' }), 'gpt-4.1');
  });

  it('frontmatter wins when CLI is absent', () => {
    assert.equal(resolveModel({ cliModel: undefined, frontmatterModel: 'claude-sonnet-4-5', prefsModel: 'whatever' }), 'claude-sonnet-4-5');
  });

  it('prefs wins when both CLI and frontmatter are absent', () => {
    assert.equal(resolveModel({ cliModel: undefined, frontmatterModel: undefined, prefsModel: 'minimax-cn/MiniMax-M2.7' }), 'minimax-cn/MiniMax-M2.7');
  });

  it('returns undefined when nothing is set (Codex and Copilot can auto-select)', () => {
    assert.equal(resolveModel({ cliModel: undefined, frontmatterModel: undefined, prefsModel: undefined }), undefined);
  });
});
