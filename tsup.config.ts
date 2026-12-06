import { defineConfig } from 'tsup';

// `src/bin.ts` is published as `dist/cli.js` (the package `bin`).
// `inventory.py` is embedded in the bundle as a plain string.
export default defineConfig({
  entry: { cli: 'src/bin.ts' },
  format: ['esm'],
  target: 'node20',
  platform: 'node',
  clean: true,
  sourcemap: false,
  dts: false,
  loader: { '.py': 'text' },
  banner: { js: '#!/usr/bin/env node' },
});
