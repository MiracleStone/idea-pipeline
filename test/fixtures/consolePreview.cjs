'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createConsoleFixture } = require('./consoleFixture.ts');

async function main() {
  const evidenceRoot = path.resolve(process.argv[2]);
  const ownershipFile = path.join(evidenceRoot, 'ownership.json');
  if (!fs.existsSync(ownershipFile)) throw new Error('Preview requires a task-owned evidence directory');
  const ownership = JSON.parse(fs.readFileSync(ownershipFile, 'utf8'));
  if (ownership.directory !== evidenceRoot || ownership.task !== 'workflow-console-implementation') throw new Error('Unexpected preview ownership');
  const pipeline = require('../../dist/index.js');
  const fixture = await createConsoleFixture({ storeRoot: path.join(evidenceRoot, 'store'), retry: true, gate: async (node, _attempt, phase) => {
    if (node !== 'ui') return;
    const release = path.join(evidenceRoot, `release-${phase}`);
    while (!fs.existsSync(release)) await new Promise(resolve => setTimeout(resolve, 100));
  } });
  const running = fixture.run();
  running.catch(error => { fs.writeFileSync(path.join(evidenceRoot, 'run-error.txt'), String(error.stack)); });
  const viewer = await pipeline.startWorkflowConsole(fixture);
  const details = { url: viewer.url, endpoint: viewer.endpoint, pid: process.pid, workspace: path.resolve(__dirname, '../..'), storeRoot: fixture.storeRoot, runId: fixture.runId, source: 'packaged dist + offline real workflow records' };
  fs.writeFileSync(path.join(evidenceRoot, 'preview.json'), JSON.stringify(details, null, 2));
  console.log(`Workflow console preview: ${viewer.url}`);
  const shutdown = async () => {
    for (const phase of ['before-tool', 'tool-running', 'text-updated']) fs.writeFileSync(path.join(evidenceRoot, `release-${phase}`), 'released on close');
    await running.catch(() => {}); await viewer.close();
  };
  process.once('SIGINT', () => { void shutdown(); }); process.once('SIGTERM', () => { void shutdown(); });
}
main().catch(error => { console.error(error); process.exitCode = 1; });
