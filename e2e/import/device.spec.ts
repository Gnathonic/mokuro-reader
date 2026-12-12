import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync
} from 'node:fs';
import {
  createServer as createLocalServer,
  request,
  type IncomingMessage,
  type ServerResponse
} from 'node:http';
import { createServer } from 'node:https';
import { basename, join } from 'node:path';
import { FIXTURE_ROOT, fixture } from './support/app';
import { noiseBytes } from './support/images';
import { readStoredVolumes, tapWorkers } from './support/page-scripts';
import type { ExpectedVolume, FixtureSpec } from './support/volumes';
import { ZipFileWriter } from './support/zip-writer';

/**
 * The import tests on a device NOTHING can drive: Safari on an iPad or iPhone
 * (no WebDriver without a Mac), a TV, a console browser. This "test" is the
 * host of a hands-on session:
 *
 *   IMPORT_DEVICE_HOST=<this machine's address on the LAN> IMPORT_E2E_SERVER=preview \
 *     E2E_PORT=5184 npx playwright test -c playwright.import.config.ts device --project=chromium
 *
 * It serves the reader over HTTPS (origin-private files and SubtleCrypto need a
 * secure context; the certificate is self-signed, so the device asks once) with
 * `device/runner.js` in front of it, and prints the address to open. On the
 * device a person downloads a zip of test files, unpacks it, picks the files
 * once; the runner imports every case through the reader's own dialog, checks
 * what was stored byte for byte — again after a page load — probes the browser
 * behaviours the import lanes stand on, and posts every result here. Results
 * are appended to a .jsonl file as they arrive. The session ends at the time
 * limit, when a `stop-<port>` file appears beside the reports, or — with
 * `IMPORT_DEVICE_END_ON_FINISH=1`, for one device — at "Finish" on the device;
 * the test fails if any case did.
 *
 * Unattended: open the address with `?auto=all` (or `shapes`, `sizes`) and the
 * page fetches the files itself — opening it is the whole job. For a browser on
 * another machine that would have to be talked into the certificate first (Safari
 * on a Mac), `IMPORT_DEVICE_LOCAL_PORT` adds a plain-HTTP listener on this
 * machine's loopback only: forward it (`ssh -R <port>:127.0.0.1:<port> <mac>`) and
 * open `http://localhost:<port>/?auto=all` there — localhost is a secure context.
 *
 * Nothing leaves the local network.
 */

const HOST = process.env.IMPORT_DEVICE_HOST;
const PORT = Number(process.env.IMPORT_DEVICE_PORT ?? 8743);
const LOCAL_PORT = Number(process.env.IMPORT_DEVICE_LOCAL_PORT ?? 0);
const MINUTES = Number(process.env.IMPORT_DEVICE_MINUTES ?? 240);
/** One device, hands-on: its Finish button ends the session. Off by default: other devices may still be running. */
const END_ON_FINISH = process.env.IMPORT_DEVICE_END_ON_FINISH === '1';
const MiB = 2 ** 20;

/** Every shape and container layout the desktop engines are held to (`integrity.spec.ts`). */
const BIG = { pages: 6, pageBytes: 12 * MiB };
const SHAPES: FixtureSpec[] = [
  { name: 'embedded-store', shape: 'embedded', method: 'store' },
  { name: 'embedded-deflate', shape: 'embedded', method: 'deflate' },
  { name: 'sidecar-store', shape: 'sidecar', method: 'store' },
  { name: 'sidecar-deflate', shape: 'sidecar', method: 'deflate' },
  { name: 'root-store', shape: 'root', method: 'store' },
  { name: 'image-only-store', shape: 'image-only', method: 'store' },
  { name: 'image-only-deflate', shape: 'image-only', method: 'deflate' },
  { name: 'multi-volume-store', shape: 'multi-volume', method: 'store', count: 3 },
  { name: 'multi-volume-deflate', shape: 'multi-volume', method: 'deflate', count: 3 },
  { name: 'nested-store', shape: 'nested', method: 'store', count: 2 },
  { name: 'nested-deflate', shape: 'nested', method: 'deflate', count: 2 },
  {
    name: 'descriptor-deflate',
    shape: 'embedded',
    method: 'deflate',
    quirks: { dataDescriptor: true }
  },
  { name: 'zip64-store', shape: 'embedded', method: 'store', quirks: { zip64: true } },
  { name: 'extra-deflate', shape: 'sidecar', method: 'deflate', quirks: { mismatchedExtra: true } },
  { name: 'prefix-store', shape: 'embedded', method: 'store', quirks: { prefixBytes: 4096 } },
  { name: 'junk-sidecar', shape: 'sidecar', method: 'deflate', quirks: { systemFiles: true } },
  {
    name: 'everything',
    shape: 'embedded',
    method: 'deflate',
    quirks: {
      dataDescriptor: true,
      zip64: true,
      mismatchedExtra: true,
      systemFiles: true,
      comment: 'x'
    }
  },
  { name: 'large-embedded-store', shape: 'embedded', method: 'store', ...BIG },
  { name: 'large-embedded-deflate', shape: 'embedded', method: 'deflate', ...BIG },
  { name: 'large-sidecar-deflate', shape: 'sidecar', method: 'deflate', ...BIG },
  { name: 'large-nested-deflate', shape: 'nested', method: 'deflate', count: 2, ...BIG }
];

/** A size ladder per layout: how large an import the device survives, and how fast. */
const LADDER_MIB = (process.env.IMPORT_DEVICE_SIZES ?? '256,1024').split(',').map(Number);
const LADDERS: { ladder: string; spec: FixtureSpec }[] = [];
for (const method of ['store', 'deflate'] as const) {
  for (const size of LADDER_MIB) {
    LADDERS.push({
      ladder: method,
      spec: {
        name: `size-${method}-${size}`,
        shape: 'embedded',
        method,
        pages: Math.round(size / 4),
        pageBytes: 4 * MiB
      }
    });
  }
}

interface DeviceCase {
  id: string;
  /** Names of the files to hand the reader, all in the unpacked folder. */
  files: string[];
  bytes: number;
  volumes: ExpectedVolume[];
  /** Stay on the device, to be read back after a load. Size-ladder cases are deleted when checked. */
  keep: boolean;
  ladder?: string;
  timeoutMs: number;
}

interface Report {
  kind: string;
  id: string;
  ok: boolean | null;
  detail?: unknown;
  load?: number;
  /** One per browser profile that opened the page: several may share a session. */
  device?: string;
}

const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

/** One STORED zip with a single top folder: Files unpacks it into exactly that folder. */
async function bundle(path: string, folder: string, files: string[]): Promise<void> {
  if (existsSync(path)) return;
  // Under a name of its own: two hosts (two builds, two ports) may start side by side.
  const part = `${path}.${process.pid}.part`;
  const zip = new ZipFileWriter(part, { method: 'store' });
  for (const file of files) await zip.add({ name: `${folder}/${basename(file)}`, file });
  await zip.close();
  renameSync(part, path);
}

test.skip(!HOST, 'a hands-on session: set IMPORT_DEVICE_HOST to host one (see the comment above)');

test('a device nothing can automate imports every case intact', async ({ baseURL }) => {
  test.setTimeout((MINUTES + 30) * 60_000);
  const dir = join(FIXTURE_ROOT, 'device');
  mkdirSync(dir, { recursive: true });

  // -- what the device will pick
  const cases: DeviceCase[] = [];
  const sets: { name: string; path: string; files: string[] }[] = [
    { name: 'import-test-shapes', path: '', files: [] },
    { name: 'import-test-sizes', path: '', files: [] }
  ];
  const add = async (spec: FixtureSpec, set: number, ladder?: string) => {
    const built = await fixture(spec);
    if (!('files' in built.pick)) throw new Error('a device picks files');
    sets[set].files.push(...built.pick.files);
    cases.push({
      id: spec.name,
      files: built.pick.files.map((path) => basename(path)),
      bytes: built.pickedBytes,
      volumes: built.volumes,
      keep: !ladder,
      ...(ladder ? { ladder } : {}),
      timeoutMs: Math.max(120_000, (built.pickedBytes / MiB) * 1500)
    });
  };
  for (const spec of SHAPES) await add(spec, 0);
  for (const { ladder, spec } of LADDERS) await add(spec, 1, ladder);

  const probeSize = 24 * MiB;
  const probeBytes = noiseBytes(probeSize, 4242);
  const probePath = join(dir, 'reference-probe.bin');
  if (!existsSync(probePath)) writeFileSync(probePath, probeBytes);
  sets[0].files.push(probePath);
  const ranges = [
    [0, 1000],
    [1000, 9 * MiB],
    [9 * MiB, probeSize]
  ].map(([from, to]) => ({ from, to, sha256: sha256(probeBytes.subarray(from, to)) }));

  const session = sha256(Buffer.from(JSON.stringify(cases))).slice(0, 12);
  for (const set of sets) {
    set.path = join(dir, `${set.name}-${session}.zip`);
    await bundle(set.path, set.name, set.files);
  }
  /** Every file by name, for a page that fetches them itself. */
  const served = new Map<string, string>();
  for (const set of sets) for (const file of set.files) served.set(basename(file), file);
  const manifest = JSON.stringify({
    session,
    files: Object.fromEntries([...served].map(([name, path]) => [name, statSync(path).size])),
    sets: sets.map((set) => ({
      name: set.name,
      bytes: statSync(set.path).size,
      url: `/__device/bundle/${set.name}.zip`
    })),
    probe: { name: basename(probePath), size: probeSize, sha256: sha256(probeBytes), ranges },
    cases
  });
  const runner =
    `const HOST = { tapWorkers: ${tapWorkers.toString()}, readStoredVolumes: ${readStoredVolumes.toString()} };\n` +
    readFileSync(join(import.meta.dirname, 'device', 'runner.js'), 'utf8');

  // -- a certificate for this address
  const key = join(dir, `${HOST}.key`);
  const cert = join(dir, `${HOST}.crt`);
  if (!existsSync(cert)) {
    const san = /^[0-9.]+$/.test(HOST!) ? `IP:${HOST}` : `DNS:${HOST}`;
    execFileSync(
      'openssl',
      [
        'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '30',
        '-keyout', key, '-out', cert,
        '-subj', '/CN=import device test',
        '-addext', `subjectAltName=${san}`
      ],
      { stdio: 'ignore' }
    ); // prettier-ignore
  }

  // -- the server: the reader behind it, the runner in front
  const upstream = new URL(baseURL!);
  const log = join(dir, `reports-${PORT}.jsonl`);
  const reports: Report[] = [];
  let finished = false;
  const handle = (req: IncomingMessage, res: ServerResponse) => {
    const path = new URL(req.url ?? '/', 'https://device').pathname;
    if (path === '/__device/runner.js') {
      res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' });
      return void res.end(runner);
    }
    if (path === '/__device/manifest.json') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      return void res.end(manifest);
    }
    const set = sets.find((s) => path === `/__device/bundle/${s.name}.zip`);
    if (set) {
      res.writeHead(200, {
        'content-type': 'application/zip',
        'content-length': statSync(set.path).size,
        'content-disposition': `attachment; filename="${set.name}.zip"`
      });
      if (req.method === 'HEAD') return void res.end();
      return void createReadStream(set.path).pipe(res);
    }
    if (path.startsWith('/__device/file/')) {
      const file = served.get(decodeURIComponent(path.slice('/__device/file/'.length)));
      if (!file) return void res.writeHead(404).end();
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': statSync(file).size,
        'cache-control': 'no-store'
      });
      return void createReadStream(file).pipe(res);
    }
    if (path === '/__device/report' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        try {
          const report = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Report;
          reports.push(report);
          appendFileSync(log, JSON.stringify({ at: new Date().toISOString(), ...report }) + '\n');
          const mark = report.ok === true ? 'PASS' : report.ok === false ? 'FAIL' : 'info';
          console.log(
            `[device] ${mark} ${report.kind} ${report.id} ${JSON.stringify(report.detail ?? '').slice(0, 300)}`
          );
          if (report.kind === 'finished' && END_ON_FINISH) finished = true;
        } catch {
          // Not a report: ignore it.
        }
        res.writeHead(204).end();
      });
      return;
    }
    const proxied = request(
      {
        host: upstream.hostname,
        port: upstream.port,
        path: req.url,
        method: req.method,
        headers: { ...req.headers, host: upstream.host, 'accept-encoding': 'identity' }
      },
      (answer) => {
        const html = String(answer.headers['content-type'] ?? '').includes('text/html');
        if (!html) {
          res.writeHead(answer.statusCode ?? 502, answer.headers);
          return void answer.pipe(res);
        }
        // The runner goes first in <head>: it must wrap Worker before the reader starts.
        const chunks: Buffer[] = [];
        answer.on('data', (chunk: Buffer) => chunks.push(chunk));
        answer.on('end', () => {
          const page = Buffer.concat(chunks)
            .toString('utf8')
            .replace(
              /<head[^>]*>/i,
              (head) => `${head}<script src="/__device/runner.js"></script>`
            );
          const headers = { ...answer.headers, 'cache-control': 'no-store' };
          delete headers['content-length'];
          delete headers.etag;
          delete headers['last-modified'];
          res.writeHead(answer.statusCode ?? 502, headers);
          res.end(page);
        });
      }
    );
    proxied.on('error', (error) => res.writeHead(502).end(String(error)));
    req.pipe(proxied);
  };
  const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, handle);
  await new Promise<void>((resolve) => server.listen(PORT, '0.0.0.0', resolve));
  // Loopback only: reachable from elsewhere through a forwarded port, never from the network.
  const local = LOCAL_PORT ? createLocalServer(handle) : null;
  if (local) await new Promise<void>((resolve) => local.listen(LOCAL_PORT, '127.0.0.1', resolve));

  console.log(
    `\n[device] open  https://${HOST}:${PORT}/  on the device (accept the certificate once)` +
      `\n[device]   or  https://${HOST}:${PORT}/?auto=all  to have it fetch the files itself` +
      (local
        ? `\n[device]   or  http://localhost:${LOCAL_PORT}/?auto=all  through a forwarded port`
        : '') +
      `\n[device] session ${session}: ${cases.length} cases, results in ${log}\n`
  );

  try {
    const deadline = Date.now() + MINUTES * 60_000;
    const stop = join(dir, `stop-${PORT}`);
    while (!finished && Date.now() < deadline && !existsSync(stop)) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  } finally {
    for (const each of local ? [server, local] : [server]) {
      each.closeAllConnections();
      await new Promise((resolve) => each.close(resolve));
    }
  }

  expect(
    reports.some((r) => r.kind === 'environment'),
    'a device opened the page'
  ).toBe(true);
  // The last word on each case and each read-back; probes describe the browser and never fail the run.
  const last = new Map<string, Report>();
  for (const report of reports) {
    if (report.kind === 'import' || report.kind === 'stored' || report.kind === 'reader') {
      last.set(`${report.device ?? ''} ${report.kind} ${report.id}`, report);
    }
  }
  expect(
    [...last.values()]
      .filter((r) => r.ok === false)
      .map((r) => `${r.device ?? ''} ${r.kind} ${r.id}: ${JSON.stringify(r.detail).slice(0, 400)}`),
    'every import on every device stored exactly what went in'
  ).toEqual([]);
  const ran = new Set([...last.values()].filter((r) => r.kind === 'import').map((r) => r.id));
  expect(
    cases.filter((c) => !ran.has(c.id)).map((c) => c.id),
    'every case was run'
  ).toEqual([]);
});
