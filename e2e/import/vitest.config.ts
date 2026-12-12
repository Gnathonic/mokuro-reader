import { defineConfig } from 'vitest/config';

/**
 * Unit tests of the import test framework's own Node code (the fixture
 * writers in `support/`): plain Node, none of the app's jsdom setup.
 *
 *   npx vitest run -c e2e/import/vitest.config.ts
 */
export default defineConfig({
  // Beside the app's own Vite cache, not a stray node_modules next to the specs.
  cacheDir: '../../node_modules/.vite-import-support',
  test: {
    root: import.meta.dirname,
    include: ['support/**/*.test.ts'],
    environment: 'node'
  }
});
