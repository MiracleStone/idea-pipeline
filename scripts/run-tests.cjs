'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const root = path.resolve(__dirname, '..');
function pipelineTests(scope = 'all') {
  const files=[];
  function visit(dir) { for(const entry of fs.readdirSync(dir,{withFileTypes:true})) { const file=path.join(dir,entry.name); if(entry.isDirectory()) {if(scope!=='fast'||entry.name!=='extended') visit(file);} else if(entry.name.endsWith('.test.ts')) files.push(file); } }
  visit(path.join(root,'test')); return files.sort();
}
function main(argv) {
  const mode=argv[0];
  if(!['--syntax','--all','--fast','--files'].includes(mode)||(mode!=='--files'&&argv.length!==1)||(mode==='--files'&&argv.length<2)) throw new Error('Use --syntax, --fast, --all, or --files <absolute test paths>.');
  const all=pipelineTests();
  if(mode==='--syntax') {for(const file of all) require('./prebuilt-test-transform.cjs').process(fs.readFileSync(file,'utf8'),file); return;}
  let files=mode==='--files'?argv.slice(1).map(file=>path.resolve(file)):pipelineTests(mode.slice(2));
  if(files.some(file=>!all.includes(file))) throw new Error('Invalid pipeline test selection.');
  if((mode==='--all'||files.some(file=>file.includes(`${path.sep}extended${path.sep}`)))&&process.env.CI!=='true'&&process.env.CI!=='1') throw new Error('Extended pipeline tests require CI=true and use disposable fixture repositories.');
  let optionalTransport=true; try{require.resolve('@nomi/agent-link/client');}catch{optionalTransport=false;}
  if(!optionalTransport) {const optionalTests=new Set(['remote-command-link.test.ts','remote-model-smoke.test.ts']); const skipped=files.filter(file=>optionalTests.has(path.basename(file))); if(skipped.length) console.log(`Skipping optional paired transport fixtures (install @nomi/agent-link): ${skipped.map(file=>path.basename(file)).join(', ')}`); files=files.filter(file=>!optionalTests.has(path.basename(file)));}
  if(!files.length) throw new Error('No runnable tests selected.');
  const result=spawnSync(process.execPath,['--import','tsx','--import','./test/setup.ts','--test','--test-concurrency=1',...files],{cwd:root,stdio:'inherit',windowsHide:true});
  if(result.error) throw result.error; process.exitCode=result.status??1;
}
if(require.main===module) {try{main(process.argv.slice(2));}catch(error){console.error(error.message);process.exitCode=1;}}
module.exports={pipelineTests,main};
