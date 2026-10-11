'use strict';
const fs = require('node:fs');
const path = require('node:path');
const transformer = require(path.resolve(__dirname, '../../scripts/prebuilt-test-transform.cjs'));
require.extensions['.ts'] = (module, filename) => {
  module._compile(transformer.process(fs.readFileSync(filename, 'utf8'), filename).code, filename);
};
