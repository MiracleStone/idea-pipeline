import fs from 'node:fs';
import path from 'node:path';
import { runRemoteAgentStdio } from '../../src/remote/stdio';

const mode = process.argv[2] ?? 'edit';
void runRemoteAgentStdio({
  workspaceRoot: process.argv[3]!, heartbeatMs: 25,
  adapterFor: (id) => ({ id, async run(input) {
    if (mode === 'disconnect') process.exit(7);
    if (mode === 'corrupt') { process.stdout.write('not-json\n'); return { ok: false, exitCode: 1, durationMs: 1, summary: 'corrupt' }; }
    input.log('remote agent inspecting input');
    if (mode === 'uncertain') return { ok: false, exitCode: null, durationMs: 1, summary: 'termination unconfirmed', cleanupPending: true };
    if (mode === 'hold') {
      await new Promise<void>((resolve) => {
        if (input.signal?.aborted) resolve();
        else input.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      return { ok: false, exitCode: null, durationMs: 1, summary: 'remote cancellation confirmed' };
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (mode === 'planning') {
      const request = JSON.parse(fs.readFileSync(path.join(input.repoRoot, 'request.json'), 'utf8'));
      fs.writeFileSync(path.join(input.repoRoot, 'proposal.json'), JSON.stringify({ yaml: request.previousYaml ?? 'name: remote-proposal', rationale: 'remote planning' }));
    } else {
      const source = path.join(input.repoRoot, 'source.txt');
      fs.writeFileSync(source, `${fs.readFileSync(source, 'utf8')}\nremote edit`);
      fs.writeFileSync(path.join(input.repoRoot, 'new.bin'), Buffer.from([0, 255, 12]));
      fs.writeFileSync(path.join(input.repoRoot, '.commit-summary.md'), 'prefix: feat\ntitle: remote stage\n---\n- remote fixture\n');
      fs.unlinkSync(path.join(input.repoRoot, 'deleted.txt'));
    }
    input.log('remote agent finished edits');
    return { ok: mode !== 'fail', exitCode: mode === 'fail' ? 1 : 0, durationMs: 100, summary: mode === 'fail' ? 'remote agent failed' : 'remote agent completed',
      usage: { inputTokens: 12, cachedInputTokens: 2, outputTokens: 5, reasoningOutputTokens: 0 } };
  } }),
}).then((code) => { process.exitCode = code; });
