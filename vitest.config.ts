import { readFileSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vitest/config';

// Mirrors tsup's `.py` text loader so tests can import inventory.py as a string.
const pythonAsText: Plugin = {
  name: 'python-as-text',
  enforce: 'pre',
  load(id) {
    if (id.endsWith('.py')) {
      return `export default ${JSON.stringify(readFileSync(id, 'utf8'))};`;
    }
    return null;
  },
};

export default defineConfig({
  plugins: [pythonAsText],
  test: {
    include: ['tests/**/*.test.ts'],
    testTimeout: 30_000,
  },
});
