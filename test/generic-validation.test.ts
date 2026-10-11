import assert from 'node:assert/strict';
import test from 'node:test';
import { validateFinalHead } from '../src/cli/ideaDone';
test('generic final validation uses the project script and fails closed', async () => {
  const saved = process.env.NOMI_IDEA_PIPELINE_FINAL_VALIDATION;
  delete process.env.NOMI_IDEA_PIPELINE_FINAL_VALIDATION;
  try {
    await validateFinalHead('/fixture', 'origin/main', (command, args, cwd) => {
      assert.ok(command.startsWith('npm')); assert.deepEqual(args,['run','validate']); assert.equal(cwd,'/fixture');
      return {status:0,stdout:'',stderr:''};
    });
    await assert.rejects(validateFinalHead('/fixture','origin/main', () => ({status:1,stdout:'',stderr:'failed'})), /final validation failed/);
    process.env.NOMI_IDEA_PIPELINE_FINAL_VALIDATION = JSON.stringify({command:'node',args:['verify.cjs','{baseRef}']});
    await validateFinalHead('/fixture','origin/main', (_command,args) => { assert.deepEqual(args,['verify.cjs','origin/main']); return {status:0,stdout:'',stderr:''}; });
  } finally { if(saved === undefined) delete process.env.NOMI_IDEA_PIPELINE_FINAL_VALIDATION; else process.env.NOMI_IDEA_PIPELINE_FINAL_VALIDATION=saved; }
});
