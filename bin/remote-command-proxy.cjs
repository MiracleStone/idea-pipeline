#!/usr/bin/env node
'use strict';
const path = require('node:path');
const argv = process.argv.slice(2), values = {};
for (let index = 0; index < argv.length; index += 2) {
  const name = argv[index], value = argv[index + 1];
  if (!['--config', '--peer', '--store-root'].includes(name) || !value || value.startsWith('--') || name in values) throw new Error('Invalid command proxy options');
  values[name] = value;
}
if (!values['--config'] || !values['--peer']) throw new Error('Use remote-command-proxy --config <controller.json> --peer <peer-id> [--store-root <private-directory>]');
process.env.NOMI_IDEA_PIPELINE_REPO_ROOT ??= process.cwd();
const { runRemoteCommandProxy } = require(path.join(__dirname, '../dist/index.js'));
runRemoteCommandProxy({ configFile: values['--config'], peerId: values['--peer'], storeRoot: values['--store-root'] })
  .then(code => { process.exitCode = code; })
  .catch(error => { console.error(error.message); process.exitCode = 1; });
