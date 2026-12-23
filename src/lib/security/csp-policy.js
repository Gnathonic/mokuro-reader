// The Content-Security-Policy of the HTML shell, as SvelteKit's `csp` option.
//
// Plain JavaScript (JSDoc-typed); vite.config.ts hands it to the `sveltekit()`
// plugin.
//
// Two parts:
//
// The FLOOR (`cspFloor`) decides what may run as code in our origin: script-src,
// worker-src, object-src, base-uri, form-action. It is ENFORCED in every build and
// no setting turns it off. The app shows text from files it did not write (books,
// OCR, metadata) beside stored cloud credentials: markup that gets past a sanitiser
// must still not run. It does not stop a request going OUT (img-src and connect-src
// are not in it, and allow any host even under enforce): keeping remote URLs out of
// untrusted content is the sanitiser's job.
//
// EVERYTHING ELSE (styles, fonts, images, connections, frames, framing) is phased at
// BUILD time by the `CSP_MODE` environment variable:
//
//   off          (default) the floor alone
//   report-only  the floor, plus the whole policy as
//                `Content-Security-Policy-Report-Only`: the rest blocks nothing, but
//                every violation still fires `securitypolicyviolation`, which the
//                page's ring buffer keeps (`csp-violations.ts`). A violation of the
//                floor fires twice, once per policy.
//   enforce      the whole policy, enforced
//
// Rollout: report-only on beta, then enforce on beta, then report-only on
// production, then enforce on production. See the commit that added this file.
//
// Why each source is here — every one was found in the code or the build output,
// nothing is broad by default:
//
// script-src
//   'self'               the app's chunks, and Vercel Analytics' same-origin script
//   'wasm-unsafe-eval'   zip.js (deflate) and pica (resize) compile WebAssembly
//   apis.google.com/js/api.js, /_/scs/   gapi's loader, and the modules it pulls
//                        in itself (`client`, `picker`) from the /_/scs/ prefix
//   accounts.google.com/gsi/client       Google Identity Services
//   NEVER bare accounts.google.com or www.gstatic.com: both hosts serve JSONP
//   endpoints and AngularJS builds, the known gadgets that turn an allowed host
//   into a CSP bypass. Exact paths keep them out.
//   va.vercel-scripts.com/v1/script.debug.js   the dev server ONLY
//                        (`DEV_ANALYTICS_SCRIPT`): Vercel Analytics loads its debug
//                        build there, the same-origin script everywhere else
//   SvelteKit adds the sha256 of its own inline boot script (`mode: 'hash'`). Hash,
//   never nonce: the shell is cached by the CDN, and a cached nonce is no nonce.
// style-src
//   'self'               the built stylesheets (night mode's rules included — they
//                        live in `src/lib/styles/night-mode.css`, not in an inline
//                        <style>, which no hash in this policy would cover)
//   fonts.googleapis.com the Noto Sans JP stylesheet fallback (`web-fonts.ts`)
//   accounts.google.com/gsi/style        the stylesheet GIS adds for itself
//   cropperjs 2 (the cover and Anki crops) styles its elements' shadow roots
//   through constructed (adopted) stylesheets, which style-src does not govern.
//   Only a browser without them (Safari before 16.4) gets its fallback, a
//   <style> in each shadow root, which this policy refuses under enforce: there
//   the crop's frame, handles and shade are unstyled (see Browsers below).
// style-src-attr 'unsafe-inline'
//   Svelte `style:` bindings, Flowbite and floating-ui position everything with
//   inline style attributes. An attribute cannot run script.
// img-src 'self' blob: data: https:
//   covers and pages are object URLs; AniList, catalogs and cloud covers are https
// font-src 'self' https://fonts.gstatic.com data:
// connect-src 'self' https: http: data: blob:
//   WebDAV and catalog servers are user-chosen, any host. `http:` is for loopback
//   and LAN (AnkiConnect on 127.0.0.1, a WebDAV server at home). `data:` is
//   zip.js fetching its inlined WebAssembly; `blob:` reads object URLs back.
// frame-src
//   'self'
//   accounts.google.com  GIS
//   docs.google.com, drive.google.com     the Google Picker dialog
//   content.googleapis.com                gapi.client's request proxy frame
//   login.microsoftonline.com             MSAL's silent token renewal frame
//   login.live.com       the personal-account hop of that same frame: with the
//                        `/common` authority, a personal Microsoft account (the
//                        usual OneDrive one) is redirected through it and back.
//                        frame-src is checked on every redirect of a child
//                        frame, so without it the renewal — which MSAL falls
//                        back to once the 24 h SPA refresh token has expired —
//                        times out (monitor_window_timeout, not an
//                        interaction-required error: no reconnect prompt).
// worker-src 'self' blob: data:
//   the app's module workers and the service worker; pica starts its resize
//   workers from blob: URLs (since pica 10 its OffscreenCanvas probe runs in
//   that same blob: worker, no longer in a data: one), and zip.js starts its
//   codec workers from a data: URL (seen in the e2e run: without data: an
//   archive import inside the file worker hangs).
//   Never drop it from the floor: a missing worker-src falls back to script-src,
//   which refuses both.
// object-src 'none'; base-uri 'none'; form-action 'none'
//   The app has no plugin content and no <base>, and no form of it navigates:
//   every <form> is handled in script (preventDefault). MSAL posts a form only for
//   response modes this app does not configure. An injected <base> would re-root
//   the shell's relative URLs; an injected form would post what the user types.
// frame-ancestors 'self' (phased; vercel.json's X-Frame-Options covers it meanwhile)
// No default-src: every fetch directive that can run code is named above, and a
// default would only add media-src/manifest-src restrictions the app has no
// use for — while refusing the https: audio and video that extensions (Migaku's
// sentence audio, say) inject into the page.
//
// Browsers. 'wasm-unsafe-eval' needs Safari 16 and style-src-attr Safari 15.4.
// Older Safari (iOS/iPadOS 15 devices that cannot update) ignores what it does
// not know. So below Safari 16 WebAssembly is refused in EVERY mode, on the page
// by the floor and in the app's workers by vercel.json's worker policy; under
// enforce every inline style attribute goes too (and below 16.4 the image crops
// lose their styles, see style-src above). Safari below 16 is knowingly
// unsupported; check one such device by hand, if one is still to be supported.
//
// Not allowed: the Vercel Toolbar. Vercel injects it (scripts, frames and a
// websocket from its own hosts) into PREVIEW deployments only — beta among them —
// and the floor refuses it in every mode, so its violations show up there. Turn the toolbar
// off for the project's preview deployments (Vercel project settings) rather
// than widening this policy, so that beta enforces exactly what production does.
//
// Deliberately absent: upgrade-insecure-requests (it would rewrite the http:
// loopback/LAN requests above to https and break them), Trusted Types, COEP and
// CORP (each breaks a cross-origin integration the app relies on).
//
// Report-only needs `report-to`: SvelteKit throws while rendering EVERY page
// (a 500 everywhere) when a report-only policy has neither report-to nor
// report-uri. `report-to csp-noop` names a reporting group no Reporting-Endpoints
// header defines, so browsers send nothing anywhere. Never a same-origin
// report-uri instead: every report would be a serverless function invocation.

/** @typedef {'off' | 'report-only' | 'enforce'} CspMode */
/** @typedef {NonNullable<NonNullable<import('@sveltejs/kit/vite').Config['csp']>['directives']>} CspDirectives */
/** @typedef {NonNullable<import('@sveltejs/kit/vite').Config['csp']>} KitCsp */

/** @type {readonly CspMode[]} */
export const CSP_MODES = ['off', 'report-only', 'enforce'];

/** The reporting group a report-only policy names, defined nowhere on purpose. */
export const CSP_NOOP_REPORT_GROUP = 'csp-noop';

/**
 * What Vercel Analytics loads in place of its same-origin script when the app runs
 * in `vite dev`. No build's policy carries it.
 */
export const DEV_ANALYTICS_SCRIPT = 'https://va.vercel-scripts.com/v1/script.debug.js';

/**
 * The `CSP_MODE` value, checked. Unset or empty is `off`; anything that is not a
 * known mode fails the build — a typo must never ship the wrong phase by accident.
 *
 * @param {string | undefined} value
 * @returns {CspMode}
 */
export function parseCspMode(value) {
  const mode = (value ?? '').trim().toLowerCase();
  if (mode === '') return 'off';
  const known = CSP_MODES.find((m) => m === mode);
  if (!known) {
    throw new Error(`CSP_MODE must be one of ${CSP_MODES.join(', ')} (got "${value}")`);
  }
  return known;
}

/**
 * The always-on floor: what may run as code, enforced whatever `CSP_MODE` says.
 * A fresh object each call: SvelteKit adds its script hashes to the arrays it is
 * handed.
 *
 * @returns {CspDirectives}
 */
export function cspFloor() {
  return {
    'script-src': [
      'self',
      'wasm-unsafe-eval',
      'https://apis.google.com/js/api.js',
      'https://apis.google.com/_/scs/',
      'https://accounts.google.com/gsi/client'
    ],
    'worker-src': ['self', 'blob:', 'data:'],
    'object-src': ['none'],
    'base-uri': ['none'],
    'form-action': ['none']
  };
}

/**
 * The shell's whole policy: the floor and everything `CSP_MODE` phases. A fresh
 * object each call, as {@link cspFloor}.
 *
 * @returns {CspDirectives}
 */
export function cspDirectives() {
  return {
    ...cspFloor(),
    'style-src': ['self', 'https://fonts.googleapis.com', 'https://accounts.google.com/gsi/style'],
    'style-src-attr': ['unsafe-inline'],
    'img-src': ['self', 'blob:', 'data:', 'https:'],
    'font-src': ['self', 'https://fonts.gstatic.com', 'data:'],
    'connect-src': ['self', 'https:', 'http:', 'data:', 'blob:'],
    'frame-src': [
      'self',
      'https://accounts.google.com',
      'https://docs.google.com',
      'https://drive.google.com',
      'https://content.googleapis.com',
      'https://login.microsoftonline.com',
      'https://login.live.com'
    ],
    'frame-ancestors': ['self']
  };
}

/**
 * SvelteKit's `csp` option for a mode. Always `mode: 'hash'`: the default, `'auto'`, would
 * use nonces on the server-rendered shell. `directives` is never missing: every mode
 * enforces at least the floor.
 *
 * @param {CspMode} mode
 * @param {{ devServer?: boolean }} [options] `devServer`: this is `vite dev`, not a build
 * @returns {KitCsp}
 */
export function kitCsp(mode, { devServer = false } = {}) {
  /** @param {CspDirectives} directives */
  const forServer = (directives) => {
    if (devServer) directives['script-src']?.push(DEV_ANALYTICS_SCRIPT);
    return directives;
  };
  switch (mode) {
    case 'off':
      return { mode: 'hash', directives: forServer(cspFloor()) };
    case 'enforce':
      return { mode: 'hash', directives: forServer(cspDirectives()) };
    case 'report-only':
      return {
        mode: 'hash',
        directives: forServer(cspFloor()),
        reportOnly: { ...forServer(cspDirectives()), 'report-to': [CSP_NOOP_REPORT_GROUP] }
      };
  }
}
