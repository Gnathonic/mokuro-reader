#!/usr/bin/env node
// Vendors the in-browser OCR package (`bunko-web`) that mokuro-bunko builds and
// publishes with its releases, into src/lib/browser-ocr/bunko-web/, and checks
// the vendored copy. That directory is never edited or rebuilt by hand: it is
// replaced whole by this script (docs/agents/ocr-layers.md, "The in-browser OCR
// package").
//
// Usage (from anywhere; paths are relative to the repository this script is in):
//
//   node scripts/vendor-bunko-web.mjs v0.8.0-beta.2      # vendor a bunko release
//   node scripts/vendor-bunko-web.mjs --file x.tar.gz    # vendor a local tarball
//   node scripts/vendor-bunko-web.mjs --check            # offline: files match their records
//   node scripts/vendor-bunko-web.mjs --verify-release   # re-download the release, compare
//
// Options: --root DIR (the repository to work on; tests point it at a temp tree),
// --base-url URL (where release assets live, `<base>/<tag>/<asset>`; https, or
// http on localhost only), --allow-hand-built (with --verify-release: the one
// hand-built copy that predates the published package passes with a warning
// instead of exit 3).
//
// Package layout 1, as bunko publishes it: the asset `bunko-web-<version>.tar.gz`
// on the GitHub release `v<version>` of Gnathonic/mokuro-bunko, listed in the
// release's `SHA256SUMS`, holding one directory `bunko-web/` with exactly the
// six files in NAMES. Its SOURCE.json records the layout, the bunko version and
// commit, the toolchain and the sha256 of the five other files.
//
// The tarball is untrusted input. Only regular files with the six expected
// names (and the `bunko-web/` directory itself) are accepted: no links, devices,
// traversal, absolute or duplicate names, and size limits on the download and on
// what it unpacks to. Every check runs in memory first; the directory is only
// replaced (through a sibling temp dir and two renames) once all of them passed.
//
// What the vendored copy came from (release tag, asset name, tarball digest,
// SOURCE.json digest) goes to src/lib/browser-ocr/bunko-web.provenance.json,
// beside the directory, so the package's own SOURCE.json stays byte-for-byte as
// published. --check (run by `npm test`, src/lib/browser-ocr/models.test.ts)
// proves the directory holds exactly the six files, SOURCE.json is the one the
// provenance pins, and every file has the digest SOURCE.json records.
// --verify-release (CI, the `bunko-web` job) re-downloads the release and
// compares it byte for byte.
//
// Exit codes: 0 ok, 1 a check failed, 2 bad usage, 3 --verify-release on a copy
// no release carries (hand-built or a local tarball).
//
// No dependencies beyond Node itself.

import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

export const REPOSITORY = 'Gnathonic/mokuro-bunko';
const DEFAULT_BASE = `https://github.com/${REPOSITORY}/releases/download`;
const LAYOUT = 1;
const TOP = 'bunko-web';
const MANIFEST = 'SOURCE.json';
const PACKAGE_FILES = [
  'bunko_web.js',
  'bunko_web.d.ts',
  'bunko_web_bg.wasm',
  'bunko_web_bg.wasm.d.ts',
  'ctc-steps.onnx'
];
const NAMES = [...PACKAGE_FILES, MANIFEST];
const DEST = 'src/lib/browser-ocr/bunko-web';
const PROVENANCE = 'src/lib/browser-ocr/bunko-web.provenance.json';

const MiB = 1024 * 1024;
const LIMITS = {
  // The 2026 package is ~0.3 MiB gzipped, ~0.9 MiB unpacked.
  tarball: 32 * MiB,
  unpacked: 64 * MiB,
  manifest: 64 * 1024,
  sums: 1 * MiB,
  pax: 64 * 1024
};

// The copy committed before bunko published the package: built by hand from an
// unmerged bunko pull request. It is the only `hand-built` copy the checks
// accept, pinned by the digest of its SOURCE.json (which pins the other five).
// Delete this, and `--allow-hand-built` in .github/workflows/ci.yml, once the
// directory is vendored from a release.
const HAND_BUILT_SOURCE_JSON = '59f183ebc31e4a925945c10afe6ee5eacfd5efb885924e1426eb713a3325cc23';

class Failure extends Error {}
class Usage extends Error {}

// For the error message: whether a vendoring run got as far as replacing anything.
let vendoring = false;
let replaced = false;

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const HEX64 = /^[0-9a-f]{64}$/;
const HEX40 = /^[0-9a-f]{40}$/;
// A tag goes into a URL path: nothing but a version.
const TAG = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?)$/;

// ─── download ────────────────────────────────────────────────────────────────

function checkBase(base) {
  let url;
  try {
    url = new URL(base);
  } catch {
    throw new Usage(`--base-url is not a URL: ${base}`);
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Usage('--base-url must be https (http only on localhost)');
  }
  return base.replace(/\/+$/, '');
}

async function download(url, limit, notFound = () => `${url}: not found (HTTP 404)`) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(120_000) });
      if (res.status === 404) throw new Failure(notFound());
      if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
      const declared = Number(res.headers.get('content-length'));
      if (declared > limit)
        throw new Failure(`${url}: ${declared} bytes is over the ${limit} limit`);
      const chunks = [];
      let total = 0;
      for await (const chunk of res.body) {
        total += chunk.byteLength;
        if (total > limit) throw new Failure(`${url}: over the ${limit} byte limit`);
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    } catch (error) {
      if (error instanceof Failure) throw error;
      lastError = error;
      if (attempt < 3) await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
  throw new Failure(`download failed after 3 attempts: ${lastError?.message ?? lastError}`);
}

/** The digest `SHA256SUMS` lists for `asset` (sha256sum's format, text or binary mode). */
export function sumFor(sums, asset) {
  const text = sums.toString('utf8');
  const found = new Set();
  for (const line of text.split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64}) [ *](.+)$/.exec(line);
    if (m && m[2] === asset) found.add(m[1].toLowerCase());
  }
  if (found.size === 0) throw new Failure(`SHA256SUMS does not list ${asset}`);
  if (found.size > 1) throw new Failure(`SHA256SUMS lists ${asset} with different digests`);
  return [...found][0];
}

// ─── tar ─────────────────────────────────────────────────────────────────────

const text = (block, at, len) => {
  const field = block.subarray(at, at + len);
  const nul = field.indexOf(0);
  return field.subarray(0, nul < 0 ? len : nul).toString('utf8');
};

function octal(block, at, len, what) {
  if (block[at] & 0x80) throw new Failure(`tar: ${what} uses base-256 (too large)`);
  const s = text(block, at, len).trim();
  if (!/^[0-7]*$/.test(s)) throw new Failure(`tar: ${what} is not an octal number`);
  return s === '' ? 0 : parseInt(s, 8);
}

const PAX_KEYS = new Set([
  'path',
  'size',
  'mtime',
  'atime',
  'ctime',
  'uid',
  'gid',
  'uname',
  'gname',
  'comment'
]);

function parsePax(data) {
  if (data.length > LIMITS.pax) throw new Failure('tar: pax header too large');
  const out = {};
  let at = 0;
  while (at < data.length) {
    const space = data.indexOf(0x20, at);
    const len = space < 0 ? NaN : Number(data.subarray(at, space).toString('latin1'));
    if (
      !Number.isInteger(len) ||
      len <= 0 ||
      at + len > data.length ||
      data[at + len - 1] !== 0x0a
    ) {
      throw new Failure('tar: malformed pax header');
    }
    const record = data.subarray(space + 1, at + len - 1).toString('utf8');
    const eq = record.indexOf('=');
    if (eq <= 0) throw new Failure('tar: malformed pax record');
    const key = record.slice(0, eq);
    // Extended attributes (bsdtar on macOS) say nothing about the content.
    if (!PAX_KEYS.has(key) && !/^(?:LIBARCHIVE|SCHILY)\.xattr\./.test(key)) {
      throw new Failure(`tar: unsupported pax key ${JSON.stringify(key)}`);
    }
    out[key] = record.slice(eq + 1);
    at += len;
  }
  return out;
}

const TYPES = {
  1: 'a hard link',
  2: 'a symbolic link',
  3: 'a character device',
  4: 'a block device',
  6: 'a FIFO',
  7: 'a contiguous file',
  L: 'a GNU long name',
  K: 'a GNU long link name',
  S: 'a GNU sparse file'
};

/**
 * The package's files from a gzipped tarball, every rule of layout 1 enforced
 * on the archive's structure (the content is checked by checkManifest).
 * @returns {Map<string, Buffer>} the six file names → bytes
 */
export function unpack(gz) {
  if (gz.length > LIMITS.tarball)
    throw new Failure(`tarball over the ${LIMITS.tarball} byte limit`);
  let tar;
  try {
    tar = gunzipSync(gz, { maxOutputLength: LIMITS.unpacked });
  } catch (error) {
    if (error?.code === 'ERR_BUFFER_TOO_LARGE' || error instanceof RangeError) {
      throw new Failure(`tarball unpacks to more than the ${LIMITS.unpacked} byte limit`);
    }
    throw new Failure(`not a gzip file (${error?.message ?? error})`);
  }

  const files = new Map();
  let pax = null;
  let off = 0;
  for (;;) {
    if (off + 512 > tar.length) throw new Failure('tar: truncated (no end-of-archive block)');
    const block = tar.subarray(off, off + 512);
    if (block.every((b) => b === 0)) break;

    const sum = octal(block, 148, 8, 'checksum');
    let actual = 0;
    for (let i = 0; i < 512; i++) actual += i >= 148 && i < 156 ? 0x20 : block[i];
    if (sum !== actual) throw new Failure('tar: header checksum mismatch');

    const magic = block.subarray(257, 265).toString('latin1');
    const posix = magic === 'ustar\u000000';
    if (!posix && magic !== 'ustar  \u0000') throw new Failure('tar: not a ustar archive');
    const type = String.fromCharCode(block[156] || 0x30);
    let name = text(block, 0, 100);
    if (posix) {
      const prefix = text(block, 345, 155);
      if (prefix) name = `${prefix}/${name}`;
    }
    let size = octal(block, 124, 12, 'size');
    if (pax?.size !== undefined) {
      if (!/^\d+$/.test(pax.size)) throw new Failure('tar: bad pax size');
      size = Number(pax.size);
    }
    if (pax?.path !== undefined) name = pax.path;

    off += 512;
    if (off + size > tar.length) throw new Failure('tar: truncated entry');
    const data = tar.subarray(off, off + size);
    off += Math.ceil(size / 512) * 512;

    if (type === 'x' || type === 'g') {
      if (pax) throw new Failure('tar: two pax headers in a row');
      const records = parsePax(data);
      if (type === 'g') {
        // git archive's commit id is the only global header allowed: a global
        // path or size would apply to every entry after it.
        if (Object.keys(records).some((k) => k !== 'comment')) {
          throw new Failure('tar: global pax header with more than a comment');
        }
      } else pax = records;
      continue;
    }
    pax = null;

    if (TYPES[type]) throw new Failure(`tar: ${JSON.stringify(name)} is ${TYPES[type]}`);
    if (type !== '0' && type !== '5')
      throw new Failure(`tar: ${JSON.stringify(name)} has type ${JSON.stringify(type)}`);

    const parts = name.split('/');
    if (
      name.startsWith('/') ||
      name.includes('\\') ||
      parts.some((p) => p === '..' || p === '.') ||
      [...name].some((c) => c.charCodeAt(0) < 0x20)
    ) {
      throw new Failure(`tar: unsafe path ${JSON.stringify(name)}`);
    }
    if (type === '5') {
      if (name !== `${TOP}/` && name !== TOP) {
        throw new Failure(`tar: unexpected directory ${JSON.stringify(name)}`);
      }
      continue;
    }
    const file = name.startsWith(`${TOP}/`) ? name.slice(TOP.length + 1) : null;
    if (file === null || !NAMES.includes(file)) {
      throw new Failure(
        `tar: unexpected file ${JSON.stringify(name)} (layout ${LAYOUT} holds ${TOP}/ with ${NAMES.join(', ')})`
      );
    }
    if (files.has(file)) throw new Failure(`tar: ${JSON.stringify(name)} appears twice`);
    files.set(file, Buffer.from(data));
  }
  if (pax) throw new Failure('tar: pax header with no entry after it');

  const missing = NAMES.filter((n) => !files.has(n));
  if (missing.length)
    throw new Failure(`tarball is missing ${missing.map((n) => `${TOP}/${n}`).join(', ')}`);
  return files;
}

// ─── SOURCE.json ─────────────────────────────────────────────────────────────

function parseJson(bytes, what) {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (error) {
    throw new Failure(`${what} is not JSON: ${error.message}`);
  }
}

function checkDigests(manifest, files) {
  const listed = Object.keys(manifest.sha256 ?? {}).sort();
  if (JSON.stringify(listed) !== JSON.stringify([...PACKAGE_FILES].sort())) {
    throw new Failure(
      `SOURCE.json sha256 lists ${listed.join(', ') || 'nothing'}, not ${PACKAGE_FILES.join(', ')}`
    );
  }
  for (const name of PACKAGE_FILES) {
    const want = manifest.sha256[name];
    if (typeof want !== 'string' || !HEX64.test(want))
      throw new Failure(`SOURCE.json: bad sha256 for ${name}`);
    const got = sha256(files.get(name));
    if (got !== want) throw new Failure(`${name}: sha256 ${got}, SOURCE.json records ${want}`);
  }
}

/** SOURCE.json of layout 1, and every file against it. Returns the manifest. */
export function checkManifest(files, { version } = {}) {
  const bytes = files.get(MANIFEST);
  if (bytes.length > LIMITS.manifest) throw new Failure('SOURCE.json is too large');
  const manifest = parseJson(bytes, 'SOURCE.json');
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Failure('SOURCE.json is not an object');
  }
  if (manifest.layout !== LAYOUT) {
    throw new Failure(
      `SOURCE.json says layout ${JSON.stringify(manifest.layout)}; this script reads layout ${LAYOUT} (update it for the new layout first)`
    );
  }
  for (const key of ['about', 'bunko_version', 'rustc', 'wasm_bindgen', 'build', 'target_note']) {
    if (typeof manifest[key] !== 'string' || manifest[key] === '') {
      throw new Failure(`SOURCE.json: ${key} is missing or not a string`);
    }
  }
  if (typeof manifest.bunko_commit !== 'string' || !HEX40.test(manifest.bunko_commit)) {
    throw new Failure('SOURCE.json: bunko_commit is not a 40-hex commit id');
  }
  if (version !== undefined && manifest.bunko_version !== version) {
    throw new Failure(
      `SOURCE.json says bunko ${manifest.bunko_version}, the release is ${version}`
    );
  }
  checkDigests(manifest, files);
  return manifest;
}

// ─── the vendored copy ───────────────────────────────────────────────────────

function paths(root) {
  return { dest: join(root, DEST), provenance: join(root, PROVENANCE) };
}

function readVendored(dest) {
  if (!existsSync(dest) || !lstatSync(dest).isDirectory())
    throw new Failure(`${DEST} is not a directory`);
  const present = readdirSync(dest).sort();
  const extra = present.filter((n) => !NAMES.includes(n));
  const missing = NAMES.filter((n) => !present.includes(n));
  if (extra.length || missing.length) {
    throw new Failure(
      `${DEST} must hold exactly ${NAMES.join(', ')}` +
        (extra.length ? `; extra: ${extra.join(', ')}` : '') +
        (missing.length ? `; missing: ${missing.join(', ')}` : '')
    );
  }
  const files = new Map();
  for (const name of NAMES) {
    const p = join(dest, name);
    if (!lstatSync(p).isFile()) throw new Failure(`${DEST}/${name} is not a regular file`);
    files.set(name, readFileSync(p));
  }
  return files;
}

function readProvenance(file) {
  if (!existsSync(file)) throw new Failure(`${PROVENANCE} is missing`);
  const p = parseJson(readFileSync(file), PROVENANCE);
  if (!['release', 'local', 'hand-built'].includes(p?.origin)) {
    throw new Failure(`${PROVENANCE}: origin must be release, local or hand-built`);
  }
  if (typeof p.source_json_sha256 !== 'string' || !HEX64.test(p.source_json_sha256)) {
    throw new Failure(`${PROVENANCE}: bad source_json_sha256`);
  }
  if (p.origin !== 'hand-built' && !HEX64.test(p.tarball_sha256 ?? '')) {
    throw new Failure(`${PROVENANCE}: bad tarball_sha256`);
  }
  if (p.origin === 'release') {
    const m = TAG.exec(p.release ?? '');
    if (!m) throw new Failure(`${PROVENANCE}: release is not a v<version> tag`);
    if (p.asset !== `bunko-web-${m[1]}.tar.gz`)
      throw new Failure(`${PROVENANCE}: asset does not match the release`);
    if (p.bunko_version !== m[1])
      throw new Failure(`${PROVENANCE}: bunko_version does not match the release`);
  }
  return p;
}

/** The offline check. Returns the provenance and the files, or throws. */
export function check(root) {
  const { dest, provenance } = paths(root);
  const p = readProvenance(provenance);
  const files = readVendored(dest);
  const got = sha256(files.get(MANIFEST));
  if (got !== p.source_json_sha256) {
    throw new Failure(
      `${DEST}/SOURCE.json (sha256 ${got}) is not the one vendored (${p.source_json_sha256}); re-vendor, never edit by hand`
    );
  }
  if (p.origin === 'hand-built') {
    if (got !== HAND_BUILT_SOURCE_JSON) {
      throw new Failure(
        'a hand-built copy is no longer accepted: vendor a bunko release with this script'
      );
    }
    const manifest = parseJson(files.get(MANIFEST), 'SOURCE.json');
    if (manifest.bunko_commit !== p.bunko_commit)
      throw new Failure(`${PROVENANCE}: bunko_commit differs from SOURCE.json`);
    checkDigests(manifest, files);
  } else {
    const manifest = checkManifest(files, { version: p.bunko_version });
    if (manifest.bunko_commit !== p.bunko_commit)
      throw new Failure(`${PROVENANCE}: bunko_commit differs from SOURCE.json`);
  }
  return { provenance: p, files };
}

function describe(p) {
  const commit = p.bunko_commit.slice(0, 12);
  if (p.origin === 'release')
    return `bunko release ${p.release} (${p.asset}, sha256 ${p.tarball_sha256})`;
  if (p.origin === 'local')
    return `a local tarball ${p.asset} (sha256 ${p.tarball_sha256}), bunko ${p.bunko_version} at ${commit}`;
  return `a hand-built copy of bunko ${commit}, from before bunko published the package`;
}

function install(root, files, provenance) {
  const { dest, provenance: provFile } = paths(root);
  const parent = dirname(dest);
  mkdirSync(parent, { recursive: true });
  if (existsSync(dest) && !lstatSync(dest).isDirectory())
    throw new Failure(`${DEST} exists and is not a directory`);
  const fresh = join(parent, `.bunko-web.new-${process.pid}`);
  const old = join(parent, `.bunko-web.old-${process.pid}`);
  const provTmp = `${provFile}.new-${process.pid}`;
  rmSync(fresh, { recursive: true, force: true });
  rmSync(old, { recursive: true, force: true });
  mkdirSync(fresh);
  try {
    for (const name of NAMES)
      writeFileSync(join(fresh, name), files.get(name), { flag: 'wx', mode: 0o644 });
    // What landed on disk, not what was in memory.
    const written = new Map(NAMES.map((n) => [n, readFileSync(join(fresh, n))]));
    for (const name of NAMES) {
      if (!written.get(name).equals(files.get(name)))
        throw new Failure(`${name}: write did not round-trip`);
    }
    writeFileSync(provTmp, `${JSON.stringify(provenance, null, 2)}\n`);
  } catch (error) {
    rmSync(fresh, { recursive: true, force: true });
    rmSync(provTmp, { force: true });
    throw error;
  }
  replaced = true;
  if (existsSync(dest)) renameSync(dest, old);
  renameSync(fresh, dest);
  renameSync(provTmp, provFile);
  rmSync(old, { recursive: true, force: true });
}

function provenanceFor(origin, { release = null, asset, tarball }, files, manifest) {
  return {
    about:
      `Where ${DEST}/ came from. Written by scripts/vendor-bunko-web.mjs, ` +
      'never by hand; the package itself is byte-for-byte as published (docs/agents/ocr-layers.md).',
    origin,
    repository: REPOSITORY,
    release,
    asset,
    tarball_sha256: sha256(tarball),
    bunko_version: manifest.bunko_version,
    bunko_commit: manifest.bunko_commit,
    source_json_sha256: sha256(files.get(MANIFEST))
  };
}

async function fetchRelease(base, tag) {
  const m = TAG.exec(tag);
  if (!m) throw new Usage(`not a release tag: ${tag} (want v<version>, e.g. v0.8.0-beta.2)`);
  const version = m[1];
  const asset = `bunko-web-${version}.tar.gz`;
  const sums = await download(`${base}/${tag}/SHA256SUMS`, LIMITS.sums, () => {
    return `${REPOSITORY} has no release ${tag} with a SHA256SUMS asset (not published yet?)`;
  });
  const want = sumFor(sums, asset);
  const tarball = await download(`${base}/${tag}/${asset}`, LIMITS.tarball, () => {
    return `release ${tag} lists ${asset} in SHA256SUMS but has no such asset`;
  });
  const got = sha256(tarball);
  if (got !== want) throw new Failure(`${asset}: sha256 ${got}, SHA256SUMS lists ${want}`);
  const files = unpack(tarball);
  const manifest = checkManifest(files, { version });
  return { version, asset, tarball, files, manifest };
}

// ─── CLI ─────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const opts = { root: resolve(dirname(fileURLToPath(import.meta.url)), '..'), base: DEFAULT_BASE };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new Usage(`${arg} needs a value`);
      return argv[++i];
    };
    if (arg === '--root') opts.root = resolve(value());
    else if (arg === '--base-url') opts.base = value();
    else if (arg === '--file') opts.file = value();
    else if (arg === '--check') opts.mode = 'check';
    else if (arg === '--verify-release') opts.mode = 'verify';
    else if (arg === '--allow-hand-built') opts.allowHandBuilt = true;
    else if (arg.startsWith('-')) throw new Usage(`unknown option ${arg}`);
    else rest.push(arg);
  }
  if (opts.mode && (opts.file || rest.length))
    throw new Usage(`--${opts.mode === 'check' ? 'check' : 'verify-release'} takes no tag or file`);
  if (!opts.mode) {
    if (opts.file && rest.length) throw new Usage('give a release tag or --file, not both');
    if (!opts.file && rest.length !== 1)
      throw new Usage(
        'give one release tag (e.g. v0.8.0-beta.2), or --file, --check or --verify-release'
      );
    opts.mode = opts.file ? 'file' : 'release';
    opts.tag = rest[0];
  }
  opts.base = checkBase(opts.base);
  return opts;
}

async function main(argv) {
  const opts = parseArgs(argv);
  if (opts.mode === 'check') {
    const { provenance } = check(opts.root);
    console.log(
      `bunko-web: ${NAMES.length} files match their records; from ${describe(provenance)}`
    );
    return 0;
  }
  if (opts.mode === 'verify') {
    const { provenance: p, files } = check(opts.root);
    if (p.origin !== 'release') {
      const message = `the vendored copy is ${describe(p)}. No bunko release carries it, so there is nothing to compare it with.`;
      if (process.env.GITHUB_ACTIONS === 'true') {
        console.log(`::warning title=bunko-web is not from a release::${message}`);
      }
      console.log(`bunko-web: UNVERIFIED: ${message}`);
      return p.origin === 'hand-built' && opts.allowHandBuilt ? 0 : 3;
    }
    const published = await fetchRelease(opts.base, p.release);
    const digest = sha256(published.tarball);
    if (digest !== p.tarball_sha256) {
      throw new Failure(
        `${p.asset} on ${p.release} is now sha256 ${digest}; the vendored copy came from ${p.tarball_sha256}`
      );
    }
    for (const name of NAMES) {
      if (!published.files.get(name).equals(files.get(name))) {
        throw new Failure(`${DEST}/${name} differs from ${p.asset} on ${p.release}`);
      }
    }
    console.log(`bunko-web: identical to ${describe(p)}`);
    return 0;
  }

  vendoring = true;
  let source;
  if (opts.mode === 'release') {
    const r = await fetchRelease(opts.base, opts.tag);
    source = provenanceFor(
      'release',
      { release: opts.tag, asset: r.asset, tarball: r.tarball },
      r.files,
      r.manifest
    );
    install(opts.root, r.files, source);
  } else {
    const st = statSync(opts.file);
    if (!st.isFile()) throw new Usage(`${opts.file} is not a file`);
    if (st.size > LIMITS.tarball)
      throw new Failure(`${opts.file}: over the ${LIMITS.tarball} byte limit`);
    const tarball = readFileSync(opts.file);
    const files = unpack(tarball);
    const manifest = checkManifest(files);
    source = provenanceFor('local', { asset: basename(opts.file), tarball }, files, manifest);
    install(opts.root, files, source);
  }
  check(opts.root);
  console.log(`bunko-web: vendored ${describe(source)} into ${DEST}/`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      const known = error instanceof Usage || error instanceof Failure;
      console.error(`vendor-bunko-web: ${known ? error.message : (error?.stack ?? error)}`);
      if (vendoring && !replaced) console.error('vendor-bunko-web: nothing was changed');
      process.exit(error instanceof Usage ? 2 : 1);
    }
  );
}
