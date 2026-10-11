import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import {
  AUTHOR_WORKER_ENV,
  authorIdea,
  buildAuthorPrompt,
} from '../src/cli/newIdea';
import { USER_PREFS_FILE } from '../src/userPrefs';

test('pipeline author prompt tells the worker to create directly without redispatching', () => {
  const prompt = buildAuthorPrompt('Make generation logs easier to follow');

  assert.match(prompt, /already running as the idea pipeline author worker/i);
  assert.match(prompt, /Create the spark directly/i);
  assert.match(prompt, /Do not invoke ideas:new, idea-pipeline, or another agent/i);
  assert.match(prompt, /Make generation logs easier to follow/);
});

test('pipeline author worker cannot recursively launch another author worker', async () => {
  const previous = process.env[AUTHOR_WORKER_ENV];
  process.env[AUTHOR_WORKER_ENV] = '1';
  try {
    await assert.rejects(
      authorIdea('Nested author attempt'),
      /nested ideas:new dispatch blocked/,
    );
  } finally {
    if (previous === undefined) delete process.env[AUTHOR_WORKER_ENV];
    else process.env[AUTHOR_WORKER_ENV] = previous;
  }
});

test('explicit author agent overrides malformed preferences without consulting a model CLI', async () => {
  const previous = fs.existsSync(USER_PREFS_FILE) ? fs.readFileSync(USER_PREFS_FILE) : undefined;
  let authored: string | undefined;
  fs.mkdirSync(path.dirname(USER_PREFS_FILE), { recursive: true });
  fs.writeFileSync(USER_PREFS_FILE, '{invalid-json');
  try {
    authored = await authorIdea('Explicit mock author fixture', { agent: 'mock' });
    assert.equal(fs.existsSync(authored), true);
  } finally {
    if (authored) fs.unlinkSync(authored);
    if (previous === undefined) fs.unlinkSync(USER_PREFS_FILE);
    else fs.writeFileSync(USER_PREFS_FILE, previous);
  }
});
