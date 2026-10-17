'use strict';

const fs = require('node:fs');
const path = require('node:path');

const packageRoot = path.resolve(__dirname, '..');
for (const directory of ['prompts', 'workflows', 'remote-cli-templates', 'skills']) {
  const source = path.join(packageRoot, 'src', directory);
  const target = path.join(packageRoot, 'dist', directory);
  if (!fs.existsSync(source)) continue;
  fs.cpSync(source, target, { recursive: true });
}
fs.cpSync(path.join(packageRoot, 'src', 'console', 'assets'), path.join(packageRoot, 'dist', 'console', 'assets'), { recursive: true });
// Keep one browser entry so existing read-only viewers need no route change.
const consoleSource = path.join(packageRoot, 'src', 'console', 'assets');
fs.writeFileSync(path.join(packageRoot, 'dist', 'console', 'assets', 'app.js'),
  fs.readFileSync(path.join(consoleSource, 'toolPresentation.js'), 'utf8') + '\n' + fs.readFileSync(path.join(consoleSource, 'app.js'), 'utf8'));
