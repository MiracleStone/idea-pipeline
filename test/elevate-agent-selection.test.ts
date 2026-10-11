import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { elevateSparkToPlan } from '../src/cli/elevate';
import { REPO_ROOT } from '../src/fs/paths';
import { parseIdea, serializeIdea } from '../src/schema/ideaSchema';

test('new CLI agents elevate without querying a model menu and retain their selected model', async () => {
  const previousPath = process.env.PATH;
  // Any accidental external model-list call must fail to locate a CLI in this fixture.
  process.env.PATH = '';
  try {
    for (const agent of ['claude-code', 'pi', 'team-cli']) {
      const file = path.join(REPO_ROOT, `${agent}-spark.md`);
      fs.writeFileSync(file, serializeIdea({ frontmatter: { id: `${agent}-spark`, title: 'A selected agent', type: 'spark', agent, model: 'selected-model' }, body: '# Idea\n\nA task' }));
      let calls = 0;
      await elevateSparkToPlan(file, { adapterFor: (id) => ({ id, run: async (input) => {
        calls++;
        assert.equal(id, agent);
        assert.equal(input.stage, 'elevate');
        assert.equal(input.model, 'selected-model');
        fs.writeFileSync(path.join(input.repoRoot, '.refined-body.md'), '# Idea\n\n## Why\n\nA refined task');
        return { ok: true, exitCode: 0, durationMs: 1, summary: 'refined' };
      } }) });
      assert.equal(calls, 1);
      const result = parseIdea(fs.readFileSync(file, 'utf8'));
      assert.equal(result.frontmatter.type, 'plan');
      assert.equal(result.frontmatter.agent, agent);
      assert.equal(result.frontmatter.model, 'selected-model');
      fs.unlinkSync(file);
    }
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  }
});
