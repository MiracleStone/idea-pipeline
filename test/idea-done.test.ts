import assert from 'node:assert/strict';
import { test } from 'node:test';

import { sanitizeSquashCommitBody, squashMergeArgs } from '../src/cli/ideaDone';

test('squash merge pins the finalized branch head and supplies a trailer-free commit message', () => {
  assert.deepEqual(
    squashMergeArgs(
      {
        number: 15,
        state: 'OPEN',
        baseRefName: 'master',
        title: 'feat: add deterministic squash messages',
        body: [
          '## Summary',
          '- Keep the final commit message deterministic',
          '',
          '---------',
          '',
          'Co-authored-by: Nomi Fixture <fixture@example.com>',
        ].join('\n'),
      },
      'fedcba9876543210fedcba9876543210fedcba98',
    ),
    [
      'pr',
      'merge',
      '15',
      '--squash',
      '--match-head-commit',
      'fedcba9876543210fedcba9876543210fedcba98',
      '--subject',
      'feat: add deterministic squash messages',
      '--body',
      '## Summary\n- Keep the final commit message deterministic',
    ],
  );
});

test('squash commit body removes co-author trailers case-insensitively', () => {
  assert.equal(
    sanitizeSquashCommitBody([
      '- Preserve the meaningful summary',
      'co-AUTHORED-by: Example Person <person@example.com>',
      '- Preserve later content too',
    ].join('\n')),
    '- Preserve the meaningful summary\n- Preserve later content too',
  );
});
