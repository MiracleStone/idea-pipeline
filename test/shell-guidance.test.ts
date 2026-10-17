import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { bashClientCommand, piShellGuidance } from '../src/adapters/shellGuidance';

test('Bash client command preserves literal paths containing spaces, quotes and shell metacharacters', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-shell-guidance-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = path.join(root, "client ' $ literal.cjs");
  fs.writeFileSync(script, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
  const bash = process.platform === 'win32' ? path.resolve(execFileSync('git', ['--exec-path'], { encoding: 'utf8', windowsHide: true }).trim(), '../../..', 'bin/bash.exe') : '/bin/bash';
  const result = execFileSync(bash, ['-c', `${bashClientCommand(process.execPath, script)} status 'message with spaces'`], { encoding: 'utf8', windowsHide: true });
  assert.deepEqual(JSON.parse(result), ['status', 'message with spaces']);
  assert(piShellGuidance('win32').includes('native Windows, not WSL'));
  assert(!piShellGuidance('linux').includes('This Pi process is native Windows'));
});
