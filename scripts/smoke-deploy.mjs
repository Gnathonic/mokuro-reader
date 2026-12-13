#!/usr/bin/env node
/**
 * Post-deploy smoke verification against any running deployment URL.
 *
 * Usage:
 *   DEPLOYMENT_URL=https://example.test node scripts/smoke-deploy.mjs
 *   EXPECT_GDRIVE_AUTH_BACKEND=true DEPLOYMENT_URL=https://example.test node scripts/smoke-deploy.mjs
 *
 * Verifies:
 * 1. Shell HTTP 200 and vercel.json security headers (nosniff, XFO, COOP, Permissions-Policy).
 * 2. /oauth/google-callback.html returns 200 with enforced CSP and X-Frame-Options: DENY.
 * 3. /api/gdrive/refresh returns Cache-Control: no-store and nosniff (and 401 — not 501 —
 *    when EXPECT_GDRIVE_AUTH_BACKEND=true, proving SvelteKit 3 src/env.ts secrets are wired).
 * 4. Headless Chromium boots cleanly with 0 pageerrors/console errors, registers the classic
 *    service worker, verifies enforced worker CSP on /_app/immutable/workers/*, and records
 *    zero app CSP violations via __mokuroCspViolations().
 */
import { chromium } from '@playwright/test';

const rawUrl = (process.env.DEPLOYMENT_URL || '').trim();
if (!rawUrl) {
  console.error('DEPLOYMENT_URL is required (e.g. DEPLOYMENT_URL=https://example.test)');
  process.exit(1);
}
const baseUrl = rawUrl.replace(/\/+$/, '');
const expectAuthBackend =
  (process.env.EXPECT_GDRIVE_AUTH_BACKEND || '').trim().toLowerCase() === 'true';

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Smoke check failed: ${message}`);
  }
}

async function checkHeaders() {
  console.log('[smoke] checking shell headers...');
  const shell = await fetch(`${baseUrl}/`, { redirect: 'follow' });
  assert(shell.status === 200, `GET / returned ${shell.status}`);
  assert(
    shell.headers.get('x-content-type-options') === 'nosniff',
    `GET / missing X-Content-Type-Options: nosniff (got ${shell.headers.get('x-content-type-options')})`
  );
  assert(
    shell.headers.get('x-frame-options') === 'SAMEORIGIN',
    `GET / missing X-Frame-Options: SAMEORIGIN (got ${shell.headers.get('x-frame-options')})`
  );
  assert(
    shell.headers.get('cross-origin-opener-policy') === 'same-origin-allow-popups',
    `GET / missing COOP same-origin-allow-popups (got ${shell.headers.get('cross-origin-opener-policy')})`
  );
  assert(
    Boolean(shell.headers.get('permissions-policy')),
    'GET / missing Permissions-Policy header'
  );
  const csp =
    shell.headers.get('content-security-policy') ||
    shell.headers.get('content-security-policy-report-only') ||
    'off';
  console.log(`[smoke] shell OK (CSP: ${csp === 'off' ? 'off' : csp.slice(0, 60) + '…'})`);

  console.log('[smoke] checking /oauth/google-callback.html...');
  const oauth = await fetch(`${baseUrl}/oauth/google-callback.html`);
  assert(oauth.status === 200, `GET /oauth/google-callback.html returned ${oauth.status}`);
  assert(
    oauth.headers.get('x-frame-options') === 'DENY',
    `GET /oauth/google-callback.html missing X-Frame-Options: DENY`
  );
  assert(
    (oauth.headers.get('content-security-policy') || '').includes("script-src 'self'"),
    'GET /oauth/google-callback.html missing enforced CSP'
  );
  assert(
    (oauth.headers.get('cache-control') || '').includes('no-store'),
    'GET /oauth/google-callback.html missing Cache-Control: no-store'
  );
  console.log('[smoke] /oauth/google-callback.html OK');

  console.log('[smoke] checking /api/gdrive/refresh...');
  const origin = new URL(baseUrl).origin;
  const refresh = await fetch(`${baseUrl}/api/gdrive/refresh`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: origin,
      'X-Requested-With': 'XMLHttpRequest'
    },
    body: '{}'
  });
  assert(
    (refresh.headers.get('cache-control') || '').includes('no-store'),
    `POST /api/gdrive/refresh missing Cache-Control: no-store (status ${refresh.status})`
  );
  assert(
    refresh.headers.get('x-content-type-options') === 'nosniff',
    'POST /api/gdrive/refresh missing X-Content-Type-Options: nosniff'
  );
  if (expectAuthBackend) {
    assert(
      refresh.status !== 501,
      'POST /api/gdrive/refresh returned 501 not_configured — check Vercel GDRIVE_* env vars and src/env.ts'
    );
    assert(
      refresh.status === 401 || refresh.status === 400,
      `POST /api/gdrive/refresh expected 401/400 without session cookie, got ${refresh.status}`
    );
  }
  console.log(`[smoke] /api/gdrive/refresh OK (HTTP ${refresh.status})`);
}

async function checkBrowser() {
  console.log('[smoke] launching headless Chromium...');
  const browser = await chromium.launch({
    ...(process.env.E2E_CHROMIUM ? { executablePath: process.env.E2E_CHROMIUM } : {})
  });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    const pageErrors = [];
    const consoleErrors = [];
    const workerUrls = [];

    page.on('pageerror', (err) => pageErrors.push(String(err)));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('worker', (w) => workerUrls.push(w.url()));

    await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.waitForFunction(() => window.location.hash === '#/catalog', null, {
      timeout: 30_000
    });

    // Give SW registration a moment to settle.
    const swState = await page.evaluate(async () => {
      if (!('serviceWorker' in navigator)) return { supported: false };
      const reg = await navigator.serviceWorker.ready.catch(() => null);
      return {
        supported: true,
        scriptURL: reg?.active?.scriptURL || reg?.installing?.scriptURL || reg?.waiting?.scriptURL
      };
    });
    assert(
      !swState.supported || (swState.scriptURL || '').endsWith('/service-worker.js'),
      `Service worker did not register /service-worker.js (got ${JSON.stringify(swState)})`
    );
    console.log(`[smoke] service worker OK (${swState.scriptURL || 'n/a'})`);

    // Check CSP violations buffer installed by hooks.client.ts.
    const violations = await page.evaluate(() => {
      const fn = globalThis.__mokuroCspViolations;
      return typeof fn === 'function' ? fn() : [];
    });
    assert(
      Array.isArray(violations) && violations.length === 0,
      `Unexpected CSP violations: ${JSON.stringify(violations)}`
    );

    // Verify worker CSP header on any built module worker URL discovered in the bundle.
    const sampleWorker = workerUrls.find((u) => u.includes('/_app/immutable/workers/'));
    if (sampleWorker) {
      const wRes = await fetch(sampleWorker);
      const wCsp = wRes.headers.get('content-security-policy') || '';
      assert(
        wCsp.includes('wasm-unsafe-eval'),
        `Worker ${sampleWorker} missing expected worker CSP (got "${wCsp}")`
      );
      console.log(`[smoke] worker CSP OK (${new URL(sampleWorker).pathname})`);
    }

    assert(pageErrors.length === 0, `Page errors on boot: ${pageErrors.join('; ')}`);
    assert(consoleErrors.length === 0, `Console errors on boot: ${consoleErrors.join('; ')}`);
    console.log('[smoke] browser boot, SW, and CSP buffer OK');
  } finally {
    await browser.close();
  }
}

await checkHeaders();
await checkBrowser();
console.log('[smoke] all deployment checks passed');
