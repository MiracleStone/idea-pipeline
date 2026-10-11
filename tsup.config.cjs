'use strict';

const { defineConfig } = require('tsup');

module.exports = defineConfig({
  entry: ['src/index.ts', 'src/runners.ts'], format: ['esm', 'cjs'], dts: true, shims: true, clean: true,
  // Bundled Node dependencies such as TypeScript still require Node built-ins.
  // Each ESM chunk needs its own require binding; CJS keeps its native binding.
  banner: ({ format }) => format === 'esm' ? {
    js: "import { createRequire as __nomiCreateRequire } from 'node:module';\nconst require = __nomiCreateRequire(import.meta.url);",
  } : undefined,
});
