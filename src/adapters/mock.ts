/**
 * Mock adapter — does nothing useful, but writes a valid `.commit-summary.md`
 * so the rest of the pipeline (validate → commit → mv) can be exercised
 * end-to-end without spending tokens on a real LLM.
 *
 * Default for `--dry-run`.
 */

import fs from 'node:fs';
import path from 'node:path';

import type { AgentAdapter, AgentRunInput, AgentRunResult } from '../agentAdapter';

export const mockAdapter: AgentAdapter = {
  id: 'mock',
  async run(input: AgentRunInput): Promise<AgentRunResult> {
    const started = Date.now();
    input.log('[mock] starting (no-op)');

    if (input.prompt.includes('`.refined-body.md`')) {
      fs.writeFileSync(
        path.join(input.repoRoot, '.refined-body.md'),
        '# Idea\n\nMock-refined executable plan.\n\n## Why\n\nExercise the isolated idea pipeline fixture.\n\n## Verification\n\n### Automated (must pass)\n\n- `npm run test:changed` exits 0.\n\n### Manual (PR reviewer eyeballs)\n\n- Scope remains limited to the fixture.\n',
        'utf8',
      );
      return {
        ok: true,
        exitCode: 0,
        durationMs: Date.now() - started,
        summary: 'mock adapter wrote .refined-body.md',
      };
    }

    const summaryPath = path.join(input.repoRoot, '.commit-summary.md');
    const lines = [
      'prefix: chore',
      `title: ideas/auto-pipeline mock run on attempt ${input.attempt}`,
      '---',
      '- mock adapter wrote no code changes',
      '- exists only to exercise the pipeline plumbing',
      '- replace with `--agent codex` for real work',
      '',
    ];
    fs.writeFileSync(summaryPath, lines.join('\n'), 'utf8');

    input.log('[mock] wrote .commit-summary.md');
    return {
      ok: true,
      exitCode: 0,
      durationMs: Date.now() - started,
      summary: 'mock adapter completed (no code changes)',
    };
  },
};
