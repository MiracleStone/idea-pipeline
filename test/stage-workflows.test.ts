import { test } from 'node:test';
import assert from 'node:assert/strict';

import { validateStageWorkflows } from '../src/validateStageWorkflows';
import { runStage } from '../src/stageRunner';

test('all stage workflows pass schema and architecture validation', () => {
  validateStageWorkflows();
});

test('author stage refuses malformed agent ids before starting an adapter', async () => {
  await assert.rejects(runStage('author', ['A test idea', '--agent', '../codex']), /valid agent identifier/);
  await assert.rejects(runStage('author', ['A test idea', '--agent']), /valid agent identifier/);
});
