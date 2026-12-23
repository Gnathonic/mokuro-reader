import type { BrowserContext } from '@playwright/test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  PPOCR_FILES,
  PPOCR_MIRROR_BASE,
  modelUrl,
  type ModelFile
} from '../../src/lib/browser-ocr/models';

const DEFAULT_CACHE_DIR = join(process.cwd(), 'node_modules', '.cache', 'browser-ocr-models');

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

async function fetchVerified(file: ModelFile): Promise<Buffer> {
  const urls = [`${PPOCR_MIRROR_BASE}/${file.name}`, modelUrl(file)];
  const errors: string[] = [];
  for (const url of urls) {
    try {
      const res = await fetch(url);
      if (!res.ok) {
        errors.push(`${url}: HTTP ${res.status}`);
        continue;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      const hash = sha256(buf);
      if (hash !== file.sha256) {
        errors.push(`${url}: sha256 mismatch (${hash.slice(0, 12)})`);
        continue;
      }
      return buf;
    } catch (err) {
      errors.push(`${url}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new Error(`Could not fetch browser OCR model ${file.name}: ${errors.join('; ')}`);
}

/**
 * Load the pinned PP-OCR Manga v0.3 files from `BROWSER_OCR_MODEL_DIR`
 * (defaulting to `node_modules/.cache/browser-ocr-models`), downloading and
 * SHA-256 verifying any missing file into the cache directory on first run.
 */
export async function ensureBrowserOcrModels(): Promise<Map<string, Buffer>> {
  const dir = process.env.BROWSER_OCR_MODEL_DIR || DEFAULT_CACHE_DIR;
  mkdirSync(dir, { recursive: true });

  const out = new Map<string, Buffer>();
  for (const file of PPOCR_FILES) {
    const localPath = join(dir, file.name);
    if (existsSync(localPath)) {
      const buf = readFileSync(localPath);
      if (buf.byteLength === file.size && sha256(buf) === file.sha256) {
        out.set(file.name, buf);
        continue;
      }
    }
    const downloaded = await fetchVerified(file);
    const tmpPath = `${localPath}.${process.pid}.part`;
    writeFileSync(tmpPath, downloaded);
    renameSync(tmpPath, localPath);
    out.set(file.name, downloaded);
  }
  return out;
}

/**
 * Intercept browser OCR model requests (both first-party GitHub mirror and
 * Hugging Face upstream) at the BrowserContext level so dedicated Web Workers
 * receive deterministic local bytes without hitting the network.
 */
export async function routeBrowserOcrModels(
  context: BrowserContext,
  models: Map<string, Buffer>
): Promise<string[]> {
  const requested: string[] = [];

  const handler = async (route: Parameters<Parameters<BrowserContext['route']>[1]>[0]) => {
    const url = route.request().url();
    requested.push(url);
    const match = PPOCR_FILES.find((f) => url.endsWith(`/${f.name}`) || url.endsWith(`/${f.path}`));
    if (!match) {
      await route.fulfill({ status: 404, body: 'not found' });
      return;
    }
    const body = models.get(match.name);
    if (!body) {
      await route.fulfill({ status: 404, body: 'missing cached model' });
      return;
    }
    await route.fulfill({
      status: 200,
      body,
      headers: {
        'Content-Type': match.name.endsWith('.txt')
          ? 'text/plain; charset=utf-8'
          : 'application/octet-stream',
        'Content-Length': String(body.byteLength),
        'Access-Control-Allow-Origin': '*'
      }
    });
  };

  await context.route('https://raw.githubusercontent.com/Gnathonic/mokuro-ocr-models/**', handler);
  await context.route('https://huggingface.co/Kellenok/**', handler);

  return requested;
}
