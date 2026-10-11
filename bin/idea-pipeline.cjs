#!/usr/bin/env node
'use strict';

const path = require('node:path');
const args = process.argv.slice(2);

function takeOption(name) {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (!value) throw new Error(`${name} requires a value`);
  args.splice(index, 2);
  return value;
}

const repoRoot = takeOption('--repo-root');
process.env.NOMI_IDEA_PIPELINE_REPO_ROOT = path.resolve(repoRoot || process.cwd());
process.env.NOMI_IDEA_PIPELINE_STATE_DIR = takeOption('--state-dir') || 'ideas';
const validateCommand = takeOption('--validate-command');
if (validateCommand) process.env.NOMI_IDEA_PIPELINE_VALIDATE_COMMAND = validateCommand;

Promise.resolve(require('../dist/index.js').runCli(args))
  .then((code) => { process.exitCode = typeof code === 'number' ? code : 0; })
  .catch((error) => {
    console.error(error instanceof Error ? error.stack || error.message : String(error));
    process.exitCode = 1;
  });
