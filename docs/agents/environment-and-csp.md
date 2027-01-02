# Environment variables, security headers and CSP

Part of the agent instructions for this repository: `CLAUDE.md` lists this file. Read it
in full before changing or reviewing code in this area.

## Environment Variables

Create a `.env.local` file for cloud provider integration:

```
VITE_GDRIVE_CLIENT_ID=your_client_id
VITE_GDRIVE_API_KEY=your_api_key
VITE_ONEDRIVE_CLIENT_ID=your_azure_app_client_id
VITE_ANILIST_CLIENT_ID=your_anilist_client_id
```

- `VITE_GDRIVE_*`: required only for Google Drive sync.
- `VITE_GDRIVE_AUTH_BACKEND=true` + the server-only `GDRIVE_CLIENT_SECRET`,
  `GDRIVE_SESSION_KEY` (`openssl rand -base64 32`), optional `GDRIVE_SESSION_KEY_PREV`,
  `GDRIVE_CLIENT_ID` (falls back to `VITE_GDRIVE_CLIENT_ID`) and `GDRIVE_POP=off`: the Drive
  auth backend (`docs/gdrive-auth-backend.md`). Secrets never take a `VITE_`/`PUBLIC_` prefix;
  `npm run build` fails if one set in its env shows up in the output. Every server variable is
  declared (private, dynamic, optional) in `src/env.ts`: SvelteKit 3's `$env/dynamic/private`
  exposes only declared variables, so an undeclared one reads as unset on every server.
- `VITE_ONEDRIVE_CLIENT_ID`: required only for OneDrive sync. Register an
  Azure AD app (any Microsoft account tenant, "common" authority) and add the
  deploy origin as a **Single-page application** redirect URI. Scopes used:
  `Files.ReadWrite`, `offline_access`, `User.Read`. When unset, the OneDrive
  option is hidden from the cloud screen.
- `VITE_ANILIST_CLIENT_ID`: required only for pushing read progress to AniList.
  Register an AniList API client (implicit grant) whose redirect URL is the deploy
  origin with a trailing slash. Searching/linking series needs no key.
- `VITE_BROWSER_OCR_MODEL_BASE`: extra mirrors for the in-browser OCR's model files
  (comma-separated base URLs, CORS, bunko's release names;
  `src/lib/browser-ocr/models.ts`). Every file is checked against bunko's
  pinned sha256. Optional: by default the files come from our pinned GitHub
  mirror (`Gnathonic/mokuro-ocr-models` via `raw.githubusercontent.com`, CORS),
  falling back to Hugging Face at bunko's pinned revision. (A GitHub release
  asset is no mirror for a browser: it sends no CORS headers.)
- MEGA, WebDAV, and Local Folder require no env vars.
- `CSP_MODE` (build time, NOT a `VITE_` var — read by `vite.config.ts`):
  `off` (default) | `report-only` | `enforce`. It phases styles, fonts, images,
  connections and frames; what may run as code is enforced in every mode, `off`
  included. See "Security headers and CSP". Any other value fails the build.

### Security headers and CSP

- **`vercel.json`** sends `X-Content-Type-Options: nosniff`, `X-Frame-Options:
SAMEORIGIN`, `Cross-Origin-Opener-Policy: same-origin-allow-popups` (never
  `same-origin`: it severs the GIS popup) and a `Permissions-Policy` denying
  unused device features (never microphone — Migaku —, clipboard, fullscreen,
  wake lock, share, local-network/loopback) on every path but `/api/` and
  `/oauth/` (those get their own rules; keep one header name per path). Both of
  those carry `Cache-Control: no-store`, `Referrer-Policy: no-referrer` and their
  own `nosniff`; `/api/` a `default-src 'none'; frame-ancestors 'none'` CSP, and
  the Drive sign-in callback (`/oauth/`) `X-Frame-Options: DENY`, `noindex` and an
  ENFORCED CSP (whatever `CSP_MODE` says) allowing only its own same-origin
  script — `google-callback.js` fetches nothing, styles nothing and has no
  inline code; keep it that way or widen that one policy with evidence. The
  module workers (`/_app/immutable/workers/*`) get their own CSP: a worker does
  not inherit the page's. That one is NOT phased by `CSP_MODE` — it is enforced
  from the first deploy. No global `Referrer-Policy` (the Drive API key's
  referrer restriction needs the origin).
- **The script floor is always on.** `cspFloor()` (`src/lib/security/csp-policy.js`) is
  enforced on the shell in every build, whatever `CSP_MODE` says: `script-src` (exact
  list below), `worker-src 'self' blob: data:`, `object-src 'none'`, `base-uri 'none'`,
  `form-action 'none'`. The app renders text from files it did not write beside stored
  cloud credentials, so markup that gets past a sanitiser must not run. Rules:
  - No setting, mode or environment turns it off, and nothing in it is loosened to
    make a feature work: change the feature.
  - `worker-src` stays in it. Without it workers fall back to `script-src`, which
    refuses zip.js's `data:` and pica's `blob:` workers, and imports hang.
  - No inline script or inline event handler anywhere, no `eval`/`new Function`, no
    `javascript:` URL, no `<base>`, and no form that navigates: handle `submit` in
    script and `preventDefault()`.
  - It stops code, not requests: `img-src` and `connect-src` are outside it and allow
    any host even under enforce. Keeping remote URLs out of untrusted content is the
    sanitiser's job, and the floor never excuses a sanitiser bug.
  - `vite dev` alone also allows Vercel Analytics' debug script
    (`DEV_ANALYTICS_SCRIPT`); no build does.
- **The shell's CSP** is SvelteKit's `csp` option (`src/lib/security/csp-policy.js`, mode
  `hash` — never nonces on a CDN-cached shell): the floor, plus everything else phased
  by `CSP_MODE`. `off` sends the floor alone; `report-only` enforces the floor and
  reports the whole policy (so a floor violation is recorded twice, `enforce` and
  `report`); `enforce` enforces it all. Every
  source in it is justified there; add a third-party host only with the same
  evidence, and NEVER bare `accounts.google.com` / `www.gstatic.com` in
  `script-src` (JSONP/AngularJS bypass gadgets — exact paths only). Report-only
  carries `report-to csp-noop` (kit 500s every page without one) and no
  Reporting-Endpoints header: reports go nowhere. No inline `<style>`/`<script>`
  in `app.html` (kit hashes only its own): styles go in a stylesheet. No
  `default-src` (it would only refuse the https: media extensions inject).
  `frame-src` carries `login.live.com` beside `login.microsoftonline.com`: MSAL's
  silent-renewal iframe sends a personal account through it. Safari below 16
  is knowingly unsupported: it does not know `'wasm-unsafe-eval'`, so the floor
  refuses it WebAssembly in every mode (and enforce, below 15.4, inline styles).
- **Vercel Toolbar**: injected into preview deployments (beta), refused by the
  floor in every mode. Turn it off for previews in the Vercel project settings rather than
  widening the policy — beta must enforce exactly what production does.
- **Violations** are kept in an in-page ring buffer (`csp-violations.ts`,
  installed by `src/hooks.client.ts`): `__mokuroCspViolations()` in the console.
  It holds 100; past that the oldest of the most repeated directive and origin goes,
  so a flood of blocked fonts cannot hide one refused script.
  A violation inside a worker fires on the worker, so every app worker calls
  `forwardWorkerCspViolations()` first thing (BroadcastChannel
  `mokuro-csp-violations`, entries `context: 'worker <path>'`); a new app worker
  must too. Third-party blob:/data: workers (zip.js codecs, pica) are not
  covered. `isAppViolation` is for the automated spec only: checking a device
  by hand, ANY entry recorded while Yomitan or Migaku is active — extension-
  attributed ones included — blocks enforcement until it is allowed or shown
  harmless, and a `script-src*` or `worker-src` one is broken today, in every mode (Chrome exempts an extension's own loads, so what does fire is its
  main-world injection, exactly what enforce would break).
- **The Google scripts** (gapi, GIS) load on demand (`google-scripts.ts`): when
  Drive is the active provider at boot, and when the cloud page mounts —
  never first inside the Connect click (the GIS popup needs its activation).
  Each waiter waits for its own script only (`loadGapiScript` for the Drive
  client and Picker, `loadGisScript` for the token client): with the auth
  backend GIS is just the popup fallback, and a blocked GIS must not take the
  Drive client down. The backend's sign-in (a full-page `location.assign` to
  Google) and renewals (`fetch('/api/gdrive/…')`, `connect-src 'self'`) need
  no Google script and nothing beyond the shell policy.
- `e2e/csp.spec.ts` builds each mode (own `MOKURO_E2E_KIT_OUT_DIR`), re-applies
  `vercel.json`'s headers, and requires zero app violations through boot,
  import, reader, OCR text, settings, night mode and the cloud page. In every mode,
  `off` included, it also injects hostile markup (inline script, event handlers,
  `javascript:`, srcdoc and blob documents, `<object>`, `<base>`, a form post) and
  requires that none of it runs; a control with the policy bypassed proves the same
  markup is live.
