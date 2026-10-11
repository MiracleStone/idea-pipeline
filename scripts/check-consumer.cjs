'use strict';
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const path = require('node:path');
const root=path.resolve(__dirname,'..');
const guard="delete process.env.NOMI_IDEA_PIPELINE_REPO_ROOT;const Module=require('node:module'),load=Module._load;Module._load=function(id,...args){if(id.startsWith('@nomi/agent-link'))throw new Error('optional transport must not load');return load.call(this,id,...args)};";
for(const esm of [false,true]) {
  const imports=esm?"const p=await import('./dist/index.mjs'),r=await import('./dist/runners.mjs');if(typeof p.runCli!=='function'||typeof r.createCliAgentWorkflowCapability!=='function')process.exit(1);":"const p=require('./dist/index.js'),r=require('./dist/runners.js');if(typeof p.runCli!=='function'||typeof r.createCliAgentWorkflowCapability!=='function')process.exit(1);";
  const code=esm?"import{createRequire}from'node:module';const require=createRequire(import.meta.url);"+guard+imports:guard+imports;
  const result=spawnSync(process.execPath,[...(esm?['--input-type=module']:[]),'-e',code],{cwd:root,encoding:'utf8',windowsHide:true});
  assert.equal(result.status,0,result.stderr);
}
console.log('CJS and ESM consumers load without project configuration or optional agent-link.');
