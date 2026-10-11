'use strict';

const { transformSync } = require('esbuild');

// Node-only app unit tests need syntax conversion, not the React Native preset.
// Tests requiring mocks before imports use an explicit require after jest.mock.
module.exports = {
  process(source, filename) {
    const extension = filename.split('.').pop();
    const loader = extension === 'tsx' ? 'tsx' : /^(?:[cm]?ts)$/.test(extension) ? 'ts' : extension === 'jsx' ? 'jsx' : 'js';
    const result = transformSync(source, {
      loader, format: 'cjs', target: 'node18', sourcemap: 'inline', sourcefile: filename,
    });
    return { code: result.code };
  },
};
