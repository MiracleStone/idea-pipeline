import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

import type { RemoteAgentRequest } from '../../src/remote/protocol';
import { runRemoteAgentStdio } from '../../src/remote/stdio';

// Observe the actual transport request before the real helper handles it. This
// fixture neither installs a CLI nor registers a profile on either machine.
const decoder = new StringDecoder('utf8');
let pending = '', received: RemoteAgentRequest | undefined;
process.stdin.on('data', (chunk: Buffer) => {
  if (received) return;
  pending += decoder.write(chunk);
  const newline = pending.indexOf('\n');
  if (newline >= 0) received = JSON.parse(pending.slice(0, newline)) as RemoteAgentRequest;
});

void runRemoteAgentStdio({ workspaceRoot: process.argv[2]!, adapterFor: id => ({ id, async run(input) {
  assert.equal(received?.type, 'start');
  assert.equal(received.agent, 'remote-only-custom');
  assert.equal(id, received.agent);
  assert.equal(input.model, received.model);
  assert.equal(input.stage, received.stage);
  const source = path.join(input.repoRoot, 'source.txt');
  const receivedSource = fs.readFileSync(source, 'utf8');
  const receivedDeleted = fs.readFileSync(path.join(input.repoRoot, 'deleted.txt'), 'utf8');
  fs.writeFileSync(path.join(input.repoRoot, 'remote-request.json'), JSON.stringify({ protocol: received.protocol,
    agent: received.agent, model: received.model, stage: received.stage, isolatedWorkspace: input.isolatedWorkspace,
    receivedSource, receivedDeleted }));
  fs.writeFileSync(source, `${receivedSource}\nremote-only edit`);
  input.log('remote-only fixture received the logical agent, model and snapshot');
  return { ok: true, exitCode: 0, durationMs: 1, summary: 'remote-only custom fixture completed' };
} }) }).then(code => { process.exitCode = code; });
