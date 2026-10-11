import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseStartOptions } from '../src/cli/startIdea';

test('start requires an explicit implementation location', () => {
  assert.throws(() => parseStartOptions(['idea']), /exactly one/);
  assert.throws(() => parseStartOptions(['idea', '--current', '--worktree']), /exactly one/);
  assert.throws(() => parseStartOptions(['idea', '--claim-only', '--worktree']), /exactly one/);
  assert.deepEqual(parseStartOptions(['idea', '--current']), {
    ideaId: 'idea', location: 'current', json: false, publishClaim: false,
  });
  assert.deepEqual(parseStartOptions(['idea', '--worktree']), {
    ideaId: 'idea', location: 'worktree', json: false, publishClaim: false,
  });
  assert.deepEqual(parseStartOptions(['idea', '--claim-only', '--json']), {
    ideaId: 'idea', location: 'claim-only', json: true, publishClaim: false,
  });
  assert.deepEqual(parseStartOptions(['idea', '--claim-only', '--publish-claim']), {
    ideaId: 'idea', location: 'claim-only', json: false, publishClaim: true,
  });
  assert.throws(() => parseStartOptions(['idea', '--current', '--publish-claim']), /requires --worktree or --claim-only/);
});
