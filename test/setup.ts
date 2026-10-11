import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { clearRepositoryLocalGitEnvironment } from '../src/git/commit';

// Git hooks export repository-local GIT_* variables. Clear them before any
// fixture path is resolved or any child process is launched, otherwise Git can
// silently operate on the developer's real checkout instead of the temp repo.
clearRepositoryLocalGitEnvironment();

const ownsFixture = !process.env.NOMI_IDEA_PIPELINE_REPO_ROOT;
process.env.NOMI_IDEA_PIPELINE_REPO_ROOT ??= mkdtempSync(join(tmpdir(), 'nomi-pipeline-test-'));
process.env.NOMI_IDEA_PIPELINE_STATE_DIR ??= 'ideas';
process.env.NOMI_IDEA_PIPELINE_VALIDATE_COMMAND ??= 'node -e "process.exit(0)"';

if (ownsFixture) {
  process.on('exit', () => {
    rmSync(process.env.NOMI_IDEA_PIPELINE_REPO_ROOT!, { recursive: true, force: true });
  });
}
