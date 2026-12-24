/**
 * scripts/vendor-bunko-web.mjs, which vendors bunko's published `bunko-web`
 * package into src/lib/browser-ocr/bunko-web/. Every tarball is built here
 * from small synthetic files, then the script runs on a temp repository tree
 * (`--root`); release downloads come from a local HTTP server (`--base-url`).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { Buffer } from 'node:buffer';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

// The one Node global read here (the project carries no `@types/node` globals).
declare const process: { execPath: string; cwd(): string; env: Record<string, string> };

const SCRIPT = join(process.cwd(), 'scripts/vendor-bunko-web.mjs');
const DEST = 'src/lib/browser-ocr/bunko-web';
const PROVENANCE = 'src/lib/browser-ocr/bunko-web.provenance.json';
const PACKAGE_FILES = [
  'bunko_web.js',
  'bunko_web.d.ts',
  'bunko_web_bg.wasm',
  'bunko_web_bg.wasm.d.ts',
  'ctc-steps.onnx'
];
const VERSION = '0.8.0-beta.2';
const TAG = `v${VERSION}`;
const ASSET = `bunko-web-${VERSION}.tar.gz`;

const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');
const bytes = (s: string) => new TextEncoder().encode(s);

// ─── a minimal tar writer, able to write what a hostile tarball holds ────────

type Entry = { name: string; data?: Uint8Array; type?: string; linkname?: string; gnu?: boolean };

function header({ name, data, type = '0', linkname = '', gnu = false }: Entry, size: number) {
  const h = new Uint8Array(512);
  const put = (at: number, s: string) => h.set(bytes(s), at);
  const oct = (at: number, len: number, n: number) =>
    put(at, n.toString(8).padStart(len - 1, '0') + '\0');
  put(0, name);
  oct(100, 8, 0o644);
  oct(108, 8, 0);
  oct(116, 8, 0);
  oct(124, 12, data ? size : 0);
  oct(136, 12, 1_700_000_000);
  h[156] = type.charCodeAt(0);
  put(157, linkname);
  put(257, gnu ? 'ustar  \0' : 'ustar\u000000');
  h.fill(0x20, 148, 156);
  const sum = h.reduce((a, b) => a + b, 0);
  put(148, sum.toString(8).padStart(6, '0') + '\0 ');
  return h;
}

function tar(entries: Entry[]) {
  const parts: Uint8Array[] = [];
  for (const entry of entries) {
    const data = entry.data ?? new Uint8Array();
    parts.push(header(entry, data.length));
    if (data.length) {
      parts.push(data);
      parts.push(new Uint8Array((512 - (data.length % 512)) % 512));
    }
  }
  parts.push(new Uint8Array(1024));
  return gzipSync(Buffer.concat(parts));
}

/** The six files of a layout-1 package, SOURCE.json computed from the rest. */
function packageFiles(
  overrides: { files?: Record<string, string>; source?: Record<string, unknown> } = {}
) {
  const files: Record<string, Uint8Array> = {};
  for (const name of PACKAGE_FILES) files[name] = bytes(`synthetic ${name}\n`);
  const source = {
    about: 'test package',
    layout: 1,
    bunko_version: VERSION,
    bunko_commit: 'a'.repeat(40),
    rustc: '1.99.1',
    wasm_bindgen: '0.2.130',
    build: 'cargo build',
    target_note: 'none',
    sha256: Object.fromEntries(PACKAGE_FILES.map((n) => [n, sha256(files[n])])),
    ...overrides.source
  };
  // A tampered file after its digest was recorded.
  for (const [name, text] of Object.entries(overrides.files ?? {})) files[name] = bytes(text);
  files['SOURCE.json'] = bytes(JSON.stringify(source, null, 2) + '\n');
  return files;
}

/** One pax record: its length counts itself. */
function paxRecord(key: string, value: string) {
  const body = ` ${key}=${value}\n`;
  let len = body.length + 1;
  while (String(len).length + body.length !== len) len++;
  return bytes(`${len}${body}`);
}

const entriesOf = (files: Record<string, Uint8Array>): Entry[] => [
  { name: 'bunko-web/', type: '5' },
  ...Object.entries(files).map(([name, data]) => ({ name: `bunko-web/${name}`, data }))
];

// ─── the temp repository and the script ──────────────────────────────────────

let root: string;
let work: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'vendor-bunko-web-root-'));
  work = mkdtempSync(join(tmpdir(), 'vendor-bunko-web-in-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
});

function run(...args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((done) => {
    execFile(
      process.execPath,
      [SCRIPT, '--root', root, ...args],
      { env: { ...process.env, GITHUB_ACTIONS: '' } },
      (error, stdout, stderr) => {
        const code = error ? ((error as { code?: number }).code ?? 1) : 0;
        done({ code, out: stdout + stderr });
      }
    );
  });
}

function tarball(gz: Uint8Array, name = ASSET) {
  const path = join(work, name);
  writeFileSync(path, gz);
  return path;
}

/** Every file under the temp root, with its digest: proves "nothing changed". */
function snapshot() {
  const out: Record<string, string> = {};
  const walk = (dir: string, rel: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) walk(p, `${rel}${entry.name}/`);
      else out[`${rel}${entry.name}`] = sha256(readFileSync(p));
    }
  };
  walk(root, '');
  return out;
}

/** A vendored copy already in place, so a failed run can be seen to leave it alone. */
async function vendorGood() {
  const { code, out } = await run('--file', tarball(tar(entriesOf(packageFiles())), 'good.tgz'));
  expect(out).toContain('vendored a local tarball good.tgz');
  expect(code).toBe(0);
}

async function expectRejected(gz: Uint8Array, message: string | RegExp) {
  await vendorGood();
  const before = snapshot();
  const { code, out } = await run('--file', tarball(gz));
  expect(out).toMatch(message);
  expect(out).toContain('nothing was changed');
  expect(code).toBe(1);
  expect(snapshot()).toEqual(before);
}

const provenance = () => JSON.parse(readFileSync(join(root, PROVENANCE), 'utf8'));

// ─── vendoring ───────────────────────────────────────────────────────────────

describe('vendor-bunko-web: a local tarball', () => {
  it('vendors a good package byte-for-byte, SOURCE.json included, and records where from', async () => {
    const files = packageFiles();
    const gz = tar(entriesOf(files));
    const { code, out } = await run('--file', tarball(gz));
    expect(out).toContain(`vendored a local tarball ${ASSET}`);
    expect(code).toBe(0);
    expect(readdirSync(join(root, DEST)).sort()).toEqual(Object.keys(files).sort());
    for (const [name, data] of Object.entries(files)) {
      expect(sha256(readFileSync(join(root, DEST, name))), name).toBe(sha256(data));
    }
    expect(provenance()).toMatchObject({
      origin: 'local',
      release: null,
      asset: ASSET,
      tarball_sha256: sha256(gz),
      bunko_version: VERSION,
      bunko_commit: 'a'.repeat(40),
      source_json_sha256: sha256(files['SOURCE.json'])
    });
    expect((await run('--check')).code).toBe(0);
    // No temp dirs left beside it.
    expect(readdirSync(join(root, 'src/lib/browser-ocr')).sort()).toEqual([
      'bunko-web',
      'bunko-web.provenance.json'
    ]);
  });

  it('replaces the whole directory, dropping a file the new package lacks', async () => {
    mkdirSync(join(root, DEST), { recursive: true });
    writeFileSync(join(root, DEST, 'stale.js'), 'old');
    await vendorGood();
    expect(existsSync(join(root, DEST, 'stale.js'))).toBe(false);
  });

  it('accepts pax headers and a GNU-format tarball', async () => {
    const entries = entriesOf(packageFiles());
    const pax = paxRecord('mtime', '1700000000.123456789');
    const withPax = tar([{ name: 'PaxHeaders/x', type: 'x', data: pax }, ...entries]);
    const first = await run('--file', tarball(withPax));
    expect(first.out).toContain('vendored');
    expect(first.code).toBe(0);
    const gnu = tar(entries.map((e) => ({ ...e, gnu: true })));
    const second = await run('--file', tarball(gnu));
    expect(second.out).toContain('vendored');
    expect(second.code).toBe(0);
  });

  it('rejects a file whose digest is not the one SOURCE.json records', async () => {
    const files = packageFiles({ files: { 'bunko_web_bg.wasm': 'tampered' } });
    await expectRejected(
      tar(entriesOf(files)),
      /bunko_web_bg\.wasm: sha256 [0-9a-f]{64}, SOURCE\.json records/
    );
  });

  it('rejects a package with a file missing', async () => {
    const files = packageFiles();
    delete files['ctc-steps.onnx'];
    await expectRejected(tar(entriesOf(files)), 'tarball is missing bunko-web/ctc-steps.onnx');
  });

  it('rejects a package with an extra file', async () => {
    const entries = [
      ...entriesOf(packageFiles()),
      { name: 'bunko-web/extra.js', data: bytes('x') }
    ];
    await expectRejected(tar(entries), 'unexpected file "bunko-web/extra.js"');
  });

  it('rejects a file outside bunko-web/', async () => {
    const entries = [...entriesOf(packageFiles()), { name: 'README.md', data: bytes('x') }];
    await expectRejected(tar(entries), 'unexpected file "README.md"');
  });

  it.each(['bunko-web/../../../escape.js', '../bunko-web/SOURCE.json', '/etc/bunko-web.js'])(
    'rejects the traversal name %s and writes nothing outside the tree',
    async (name) => {
      const entries = [{ name, data: bytes('pwned') }, ...entriesOf(packageFiles())];
      await expectRejected(tar(entries), 'unsafe path');
      expect(existsSync(join(root, '..', 'escape.js'))).toBe(false);
    }
  );

  it('rejects a traversal name hidden in a pax path', async () => {
    const pax = paxRecord('path', 'bunko-web/../../escape.js');
    const entries = [
      { name: 'PaxHeaders/x', type: 'x', data: pax },
      { name: 'bunko-web/innocent.js', data: bytes('pwned') },
      ...entriesOf(packageFiles())
    ];
    await expectRejected(tar(entries), 'unsafe path "bunko-web/../../escape.js"');
  });

  it.each([
    ['2', 'a symbolic link'],
    ['1', 'a hard link']
  ])('rejects a link (type %s)', async (type, what) => {
    const files = packageFiles();
    delete files['bunko_web.js'];
    const entries = [
      ...entriesOf(files),
      { name: 'bunko-web/bunko_web.js', type, linkname: '/etc/passwd' }
    ];
    await expectRejected(tar(entries), `"bunko-web/bunko_web.js" is ${what}`);
  });

  it('rejects a file that appears twice', async () => {
    const entries = [
      ...entriesOf(packageFiles()),
      { name: 'bunko-web/bunko_web.js', data: bytes('second copy') }
    ];
    await expectRejected(tar(entries), '"bunko-web/bunko_web.js" appears twice');
  });

  it('rejects a wrong layout number', async () => {
    const files = packageFiles({ source: { layout: 2 } });
    await expectRejected(tar(entriesOf(files)), 'SOURCE.json says layout 2');
  });

  it('rejects a SOURCE.json without the keys of layout 1', async () => {
    const files = packageFiles({ source: { bunko_commit: 'main' } });
    await expectRejected(tar(entriesOf(files)), 'bunko_commit is not a 40-hex commit id');
  });

  it('rejects a SOURCE.json that lists other files', async () => {
    const files = packageFiles({ source: { sha256: { 'bunko_web.js': 'a'.repeat(64) } } });
    await expectRejected(tar(entriesOf(files)), 'SOURCE.json sha256 lists bunko_web.js, not');
  });

  it('rejects what is not a gzipped tar', async () => {
    await expectRejected(bytes('<html>not found</html>'), 'not a gzip file');
    await expectRejected(gzipSync(bytes('x'.repeat(1024))), 'tar: checksum is not an octal number');
  });

  it('rejects a tarball that unpacks past the size limit', async () => {
    const files = packageFiles();
    const big = new Uint8Array(65 * 1024 * 1024);
    const entries = entriesOf({ ...files, 'bunko_web_bg.wasm': big });
    await expectRejected(tar(entries), 'unpacks to more than');
  });
});

// ─── releases ────────────────────────────────────────────────────────────────

describe('vendor-bunko-web: a release', () => {
  let server: Server;
  let base: string;
  let assets: Record<string, Uint8Array>;

  beforeEach(async () => {
    assets = {};
    server = createServer((req, res) => {
      const body = assets[req.url ?? ''];
      res.writeHead(body ? 200 : 404).end(body);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const address = server.address() as { port: number };
    base = `http://127.0.0.1:${address.port}/releases`;
  });
  afterEach(() => new Promise<void>((r) => server.close(() => r())));

  function publish(gz: Uint8Array, { tag = TAG, listed = sha256(gz) } = {}) {
    const asset = `bunko-web-${tag.slice(1)}.tar.gz`;
    assets[`/releases/${tag}/${asset}`] = gz;
    assets[`/releases/${tag}/SHA256SUMS`] = bytes(
      `${'0'.repeat(64)}  bunko-0.8.0-linux.tar.gz\n${listed}  ${asset}\n`
    );
  }

  it('vendors a release checked against its SHA256SUMS, then verifies it', async () => {
    const gz = tar(entriesOf(packageFiles()));
    publish(gz);
    const vendored = await run(TAG, '--base-url', base);
    expect(vendored.out).toContain(
      `vendored bunko release ${TAG} (${ASSET}, sha256 ${sha256(gz)})`
    );
    expect(vendored.code).toBe(0);
    expect(provenance()).toMatchObject({
      origin: 'release',
      release: TAG,
      asset: ASSET,
      tarball_sha256: sha256(gz)
    });
    const verified = await run('--verify-release', '--base-url', base);
    expect(verified.out).toContain(`identical to bunko release ${TAG}`);
    expect(verified.code).toBe(0);
  });

  it('rejects a tarball that is not the one SHA256SUMS lists', async () => {
    publish(tar(entriesOf(packageFiles())), { listed: 'b'.repeat(64) });
    const { code, out } = await run(TAG, '--base-url', base);
    expect(out).toContain(`SHA256SUMS lists ${'b'.repeat(64)}`);
    expect(code).toBe(1);
    expect(existsSync(join(root, DEST))).toBe(false);
  });

  it('rejects a package whose SOURCE.json names another bunko version', async () => {
    publish(tar(entriesOf(packageFiles())), { tag: 'v0.9.0' });
    const { code, out } = await run('v0.9.0', '--base-url', base);
    expect(out).toContain(`SOURCE.json says bunko ${VERSION}, the release is 0.9.0`);
    expect(code).toBe(1);
  });

  it('says so when the release has no SHA256SUMS', async () => {
    const { code, out } = await run(TAG, '--base-url', base);
    expect(out).toContain(`has no release ${TAG} with a SHA256SUMS asset`);
    expect(code).toBe(1);
  });

  it('refuses a tag that is not a version, and a plain-http base off localhost', async () => {
    expect((await run('v1.0.0/../../x', '--base-url', base)).code).toBe(2);
    expect((await run(TAG, '--base-url', 'http://example.com/r')).code).toBe(2);
  });

  it('fails verification when the release asset changed after vendoring', async () => {
    publish(tar(entriesOf(packageFiles())));
    expect((await run(TAG, '--base-url', base)).code).toBe(0);
    const files = packageFiles({ source: { about: 'rebuilt' } });
    publish(tar(entriesOf(files)));
    const { code, out } = await run('--verify-release', '--base-url', base);
    expect(out).toMatch(/is now sha256 [0-9a-f]{64}; the vendored copy came from/);
    expect(code).toBe(1);
  });
});

// ─── the offline check, and verifying what no release carries ────────────────

describe('vendor-bunko-web --check', () => {
  it('fails on a hand edit of a vendored file', async () => {
    await vendorGood();
    writeFileSync(join(root, DEST, 'bunko_web.js'), 'edited by hand');
    const { code, out } = await run('--check');
    expect(out).toMatch(/bunko_web\.js: sha256 [0-9a-f]{64}, SOURCE\.json records/);
    expect(code).toBe(1);
  });

  it('fails on an edited SOURCE.json, even one that re-records the edit', async () => {
    await vendorGood();
    const path = join(root, DEST, 'SOURCE.json');
    const source = JSON.parse(readFileSync(path, 'utf8'));
    writeFileSync(join(root, DEST, 'bunko_web.js'), 'edited by hand');
    source.sha256['bunko_web.js'] = sha256('edited by hand');
    writeFileSync(path, JSON.stringify(source, null, 2) + '\n');
    const { code, out } = await run('--check');
    expect(out).toContain('is not the one vendored');
    expect(code).toBe(1);
  });

  it('fails on a partial copy and on an extra file', async () => {
    await vendorGood();
    rmSync(join(root, DEST, 'ctc-steps.onnx'));
    writeFileSync(join(root, DEST, 'notes.txt'), '');
    const { code, out } = await run('--check');
    expect(out).toContain('extra: notes.txt; missing: ctc-steps.onnx');
    expect(code).toBe(1);
  });

  it('fails without the provenance record', async () => {
    await vendorGood();
    rmSync(join(root, PROVENANCE));
    const { code, out } = await run('--check');
    expect(out).toContain(`${PROVENANCE} is missing`);
    expect(code).toBe(1);
  });

  it('refuses to verify a local tarball against a release (exit 3)', async () => {
    await vendorGood();
    const { code, out } = await run('--verify-release');
    expect(out).toContain('UNVERIFIED');
    expect(out).toContain('No bunko release carries it');
    expect(code).toBe(3);
  });

  it('no longer knows --allow-hand-built (CI requires a release)', async () => {
    await vendorGood();
    const { code, out } = await run('--verify-release', '--allow-hand-built');
    expect(out).toContain('unknown option --allow-hand-built');
    expect(code).toBe(2);
  });

  it('accepts no hand-built copy, even the one that predated the published package', async () => {
    await vendorGood();
    const record = provenance();
    writeFileSync(
      join(root, PROVENANCE),
      JSON.stringify({
        ...record,
        origin: 'hand-built',
        release: null,
        asset: null,
        tarball_sha256: null
      })
    );
    const { code, out } = await run('--check');
    expect(out).toContain('a hand-built copy is no longer accepted');
    expect(code).toBe(1);
  });
});
