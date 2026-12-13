import { defineConfig } from '@playwright/test';

/**
 * The import test framework (`e2e/import/`): does an import store exactly what
 * went in, on every engine; does its memory stay flat as archives grow; how
 * long does it take. See `e2e/import/README.md`.
 *
 *   IMPORT_E2E_SERVER=preview   test a production build (bundled worker, service
 *                               worker) instead of the dev server
 *   E2E_PORT=<port>             the port to serve on (default 5183, never the
 *                               5173 another worktree's dev server may own)
 *   E2E_CHROMIUM=<binary>       an existing Chromium instead of the pinned one
 */
const port = Number(process.env.E2E_PORT ?? 5183);
const preview = process.env.IMPORT_E2E_SERVER === 'preview';

export default defineConfig({
  testDir: 'e2e/import',
  testMatch: '*.spec.ts',
  // On the worktree's disk: profiles (which hold a copy of every imported page) live here.
  // Playwright empties this folder when a run starts — taking a second run's
  // copied fixtures with it. A run beside another one (a device, a benchmark)
  // names its own: IMPORT_E2E_OUTPUT.
  outputDir: process.env.IMPORT_E2E_OUTPUT ?? 'test-results/import',
  timeout: 240_000,
  // Every test owns a browser and a profile, so they can run side by side —
  // except the memory and speed specs, which must run alone (`--workers=1`).
  workers: Number(process.env.IMPORT_E2E_WORKERS ?? 3),
  reporter: [['list']],
  use: { baseURL: `http://localhost:${port}` },
  projects: [
    { name: 'chromium', use: { browserName: 'chromium' } },
    { name: 'firefox', use: { browserName: 'firefox' } },
    { name: 'webkit', use: { browserName: 'webkit' } }
  ],
  webServer: {
    command: preview
      ? `npm run build && npm run preview -- --port ${port} --strictPort`
      : `npm run dev -- --port ${port} --strictPort`,
    port,
    reuseExistingServer: !process.env.CI,
    timeout: 300_000,
    env: { VITE_ANILIST_CLIENT_ID: process.env.VITE_ANILIST_CLIENT_ID || 'e2e-anilist-client' }
  }
});
