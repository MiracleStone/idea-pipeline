import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setupWorktree } from '../src/cli/run';
test('generic worktree installs a minimal project without requiring a generation script', () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'pipeline-generic-setup-'));
  const previous=process.env.NOMI_IDEA_PIPELINE_SETUP_SCRIPT;
  delete process.env.NOMI_IDEA_PIPELINE_SETUP_SCRIPT;
  const messages:string[]=[];
  try {
    fs.writeFileSync(path.join(root,'package.json'),JSON.stringify({name:'pipeline-fixture',version:'1.0.0',private:true}));
    setupWorktree(root,{log(message:string){messages.push(message);}} as Parameters<typeof setupWorktree>[1]);
    assert.ok(messages.some(message=>message.includes('npm install')));
    assert.ok(!messages.some(message=>message.includes('npm run')));
  } finally {
    if(previous===undefined) delete process.env.NOMI_IDEA_PIPELINE_SETUP_SCRIPT; else process.env.NOMI_IDEA_PIPELINE_SETUP_SCRIPT=previous;
    fs.rmSync(root,{recursive:true,force:true});
  }
});
