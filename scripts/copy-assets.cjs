'use strict';

const fs = require('node:fs');
const path = require('node:path');

const packageRoot = path.resolve(__dirname, '..');
for (const directory of ['prompts', 'workflows', 'remote-cli-templates']) {
  const source = path.join(packageRoot, 'src', directory);
  const target = path.join(packageRoot, 'dist', directory);
  if (!fs.existsSync(source)) continue;
  fs.cpSync(source, target, { recursive: true });
}
