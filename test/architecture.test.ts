import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

function sourceFiles(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const target = path.join(directory, entry.name);
    return entry.isDirectory() ? sourceFiles(target) : entry.name.endsWith('.ts') ? [target] : [];
  });
}

test('idea-pipeline does not import application internals', () => {
  const sourceRoot = path.resolve(__dirname, '..', 'src');
  const violations = sourceFiles(sourceRoot).flatMap((file) => {
    const source = fs.readFileSync(file, 'utf8');
    return /(?:from\s+|import\s*\()['"](?:[^'"]*apps\/(?:nomi|gateway)|@\/)/.test(source)
      ? [path.relative(sourceRoot, file)]
      : [];
  });
  assert.deepEqual(violations, []);
});
