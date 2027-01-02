import { describe, expect, it } from 'vitest';
import {
  CSP_MODES,
  CSP_NOOP_REPORT_GROUP,
  DEV_ANALYTICS_SCRIPT,
  cspDirectives,
  cspFloor,
  kitCsp,
  parseCspMode
} from './csp-policy.js';
import { GOOGLE_SCRIPT_URLS } from '#lib/util/sync/providers/google-drive/google-scripts.js';

describe('parseCspMode', () => {
  it('is off when unset or empty', () => {
    expect(parseCspMode(undefined)).toBe('off');
    expect(parseCspMode('')).toBe('off');
    expect(parseCspMode('  ')).toBe('off');
  });

  it('takes each mode, whatever its case and surrounding space', () => {
    expect(parseCspMode('off')).toBe('off');
    expect(parseCspMode('report-only')).toBe('report-only');
    expect(parseCspMode(' ENFORCE ')).toBe('enforce');
  });

  it('fails the build on anything else: a typo must not ship the wrong policy', () => {
    expect(() => parseCspMode('enforced')).toThrow(/CSP_MODE/);
    expect(() => parseCspMode('report_only')).toThrow(/CSP_MODE/);
  });
});

describe('kitCsp', () => {
  it('always uses hashes, never nonces (the shell is cached by the CDN)', () => {
    for (const mode of CSP_MODES) {
      expect(kitCsp(mode).mode).toBe('hash');
    }
  });

  it('every mode enforces the whole floor: no setting ships a page without it', () => {
    for (const mode of CSP_MODES) {
      expect(kitCsp(mode).directives, mode).toMatchObject(cspFloor());
    }
    // ...the default included: production sets no CSP_MODE.
    expect(kitCsp(parseCspMode(undefined)).directives).toEqual(cspFloor());
  });

  it('off: the floor alone, nothing report-only', () => {
    const csp = kitCsp('off');
    expect(csp.directives).toEqual(cspFloor());
    expect(csp.reportOnly).toBeUndefined();
  });

  it('enforce: the directives, no report-only policy, no reporting', () => {
    const csp = kitCsp('enforce');
    expect(csp.directives).toEqual(cspDirectives());
    expect(csp.reportOnly).toBeUndefined();
    expect(csp.directives?.['report-uri']).toBeUndefined();
    expect(csp.directives?.['report-to']).toBeUndefined();
  });

  it('report-only: the floor enforced, the whole policy reported, with the no-op report-to group kit requires', () => {
    // Without report-to (or report-uri) kit throws while rendering every page.
    const csp = kitCsp('report-only');
    expect(csp.directives).toEqual(cspFloor());
    expect(csp.reportOnly).toEqual({ ...cspDirectives(), 'report-to': [CSP_NOOP_REPORT_GROUP] });
    // Never a report-uri: a same-origin one makes every report a function call.
    expect(csp.reportOnly?.['report-uri']).toBeUndefined();
  });

  it('allows Vercel Analytics’ debug script on the dev server, and in no build', () => {
    for (const mode of CSP_MODES) {
      expect(JSON.stringify(kitCsp(mode)), mode).not.toContain('va.vercel-scripts.com');
      const { directives, reportOnly } = kitCsp(mode, { devServer: true });
      const expected = [...(cspFloor()['script-src'] ?? []), DEV_ANALYTICS_SCRIPT];
      expect(directives?.['script-src'], mode).toEqual(expected);
      if (mode === 'report-only') expect(reportOnly?.['script-src']).toEqual(expected);
    }
  });

  it('hands kit fresh arrays each time (kit appends its hashes to them)', () => {
    for (const mode of CSP_MODES) {
      const a = kitCsp(mode);
      a.directives?.['script-src']?.push('sha256-x');
      expect(kitCsp(mode).directives?.['script-src'], mode).not.toContain('sha256-x');
      // The two policies of one mode share no array either.
      expect(a.reportOnly?.['script-src'] ?? [], mode).not.toContain('sha256-x');
    }
  });
});

describe('the floor', () => {
  it('is exactly the directives that decide what runs as code, and where a form or <base> points', () => {
    expect(cspFloor()).toEqual({
      'script-src': [
        'self',
        'wasm-unsafe-eval',
        'https://apis.google.com/js/api.js',
        'https://apis.google.com/_/scs/',
        'https://accounts.google.com/gsi/client'
      ],
      // Without it, workers fall back to script-src: zip.js's data: and pica's
      // blob: workers would be refused.
      'worker-src': ['self', 'blob:', 'data:'],
      'object-src': ['none'],
      'base-uri': ['none'],
      'form-action': ['none']
    });
  });

  it('leaves out what is still being phased: styles, fonts, images, connections, frames', () => {
    const phased = Object.keys(cspDirectives()).filter((key) => !(key in cspFloor()));
    expect(phased.sort()).toEqual([
      'connect-src',
      'font-src',
      'frame-ancestors',
      'frame-src',
      'img-src',
      'style-src',
      'style-src-attr'
    ]);
    // A default-src would bring every one of them in by the back door.
    expect(Object.keys(cspFloor())).not.toContain('default-src');
  });
});

describe('the directives', () => {
  const d = cspDirectives();

  it('allow the Google scripts by exact path, never by bare host', () => {
    const scripts = d['script-src'] ?? [];
    for (const url of GOOGLE_SCRIPT_URLS) expect(scripts).toContain(url);
    // gapi's loader fetches its modules (client, picker) from this prefix.
    expect(scripts).toContain('https://apis.google.com/_/scs/');
    // Both hosts serve JSONP endpoints / AngularJS: allowing the host is a bypass.
    for (const bare of [
      'https://accounts.google.com',
      'accounts.google.com',
      'https://www.gstatic.com',
      'www.gstatic.com',
      'https://apis.google.com',
      'https:',
      '*'
    ]) {
      expect(scripts).not.toContain(bare);
    }
    expect(scripts).not.toContain('unsafe-inline');
    expect(scripts).not.toContain('unsafe-eval');
    expect(scripts).toEqual(['self', 'wasm-unsafe-eval', ...scripts.slice(2)]);
  });

  it('take styles from self and the two Google stylesheets, inline only in attributes', () => {
    expect(d['style-src']).toEqual([
      'self',
      'https://fonts.googleapis.com',
      'https://accounts.google.com/gsi/style'
    ]);
    expect(d['style-src-attr']).toEqual(['unsafe-inline']);
  });

  it('keep plain http open for connections only (loopback AnkiConnect, LAN WebDAV)', () => {
    expect(d['connect-src']).toEqual(['self', 'https:', 'http:', 'data:', 'blob:']);
    expect(d['img-src']).toEqual(['self', 'blob:', 'data:', 'https:']);
    expect(d['font-src']).toEqual(['self', 'https://fonts.gstatic.com', 'data:']);
  });

  it('frame only the Google and Microsoft pages the providers open', () => {
    expect(d['frame-src']).toEqual([
      'self',
      'https://accounts.google.com',
      'https://docs.google.com',
      'https://drive.google.com',
      'https://content.googleapis.com',
      'https://login.microsoftonline.com',
      // MSAL's silent renewal frame redirects a personal account through it.
      'https://login.live.com'
    ]);
  });

  it('lock down the rest', () => {
    // No default: it would refuse the https: media extensions inject (Migaku).
    expect(d['default-src']).toBeUndefined();
    expect(d['media-src']).toBeUndefined();
    // pica's resize workers are blob: URLs; zip.js's codec workers are data: URLs.
    expect(d['worker-src']).toEqual(['self', 'blob:', 'data:']);
    expect(d['object-src']).toEqual(['none']);
    expect(d['base-uri']).toEqual(['none']);
    expect(d['form-action']).toEqual(['none']);
    expect(d['frame-ancestors']).toEqual(['self']);
  });

  it('leave out what would break the app: upgrade-insecure-requests, Trusted Types', () => {
    expect(d['upgrade-insecure-requests']).toBeUndefined();
    expect(d['require-trusted-types-for']).toBeUndefined();
    expect(d['trusted-types']).toBeUndefined();
  });
});
