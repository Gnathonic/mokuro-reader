import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  PPOCR_FILES,
  PPOCR_MIRROR_BASE,
  PPOCR_REVISION,
  configuredModelBases,
  defaultModelBases,
  loadModelFile,
  modelUrl,
  modelUrls,
  type ModelFile,
  type ModelStore
} from './models';

const bytes = new TextEncoder().encode('model bytes');
const sha = createHash('sha256').update(bytes).digest('hex');
const file: ModelFile = {
  role: 'dictionary',
  path: 'd.txt',
  name: 'model_d.txt',
  sha256: sha,
  size: bytes.length
};

function memoryStore(): ModelStore & { map: Map<string, Uint8Array<ArrayBuffer>> } {
  const map = new Map<string, Uint8Array<ArrayBuffer>>();
  return {
    map,
    get: async (k) => map.get(k) ?? null,
    put: async (k, v) => void map.set(k, v)
  };
}

describe('model files', () => {
  it('are fetched from the pinned revision', () => {
    expect(modelUrl(PPOCR_FILES[0])).toBe(
      `https://huggingface.co/Kellenok/PP-OCRv6_manga/resolve/${PPOCR_REVISION}/det/manga_det.onnx`
    );
  });

  it('download once, checked against the pinned hash, then come from the store', async () => {
    const store = memoryStore();
    const fetchImpl = vi.fn(async () => new Response(bytes));
    expect([...(await loadModelFile(file, store, fetchImpl as typeof fetch))]).toEqual([...bytes]);
    expect([...store.map.get(sha)!]).toEqual([...bytes]);
    expect([...(await loadModelFile(file, store, fetchImpl as typeof fetch))]).toEqual([...bytes]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('refuse a file that does not match its hash, and store nothing', async () => {
    const store = memoryStore();
    const fetchImpl = async () => new Response(new TextEncoder().encode('tampered!!!'));
    await expect(loadModelFile(file, store, fetchImpl as typeof fetch)).rejects.toThrow(
      /not the pinned file/
    );
    expect(store.map.size).toBe(0);
  });

  it('download again when the store holds a truncated copy', async () => {
    const store = memoryStore();
    store.map.set(sha, bytes.slice(0, 3));
    const fetchImpl = vi.fn(async () => new Response(bytes));
    expect([...(await loadModelFile(file, store, fetchImpl as typeof fetch))]).toEqual([...bytes]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('does not emit download progress when served from the store', async () => {
    const store = memoryStore();
    store.map.set(sha, bytes);
    const onProgress = vi.fn();
    const fetchImpl = vi.fn(async () => new Response(bytes));
    expect([...(await loadModelFile(file, store, fetchImpl as typeof fetch, onProgress))]).toEqual([
      ...bytes
    ]);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(onProgress).not.toHaveBeenCalled();
  });

  it('stops immediately when aborted instead of trying fallback mirrors', async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchImpl = vi.fn(async () => new Response(bytes));
    await expect(
      loadModelFile(
        file,
        null,
        fetchImpl as unknown as typeof fetch,
        undefined,
        ['https://a.example.com/x', 'https://b.example.com/x'],
        controller.signal
      )
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('model sources', () => {
  it('defaults to the hosted GitHub mirror first, then falls back to upstream', () => {
    expect(defaultModelBases('')).toEqual([PPOCR_MIRROR_BASE]);
    expect(modelUrls(file, defaultModelBases(''))).toEqual([
      `${PPOCR_MIRROR_BASE}/model_d.txt`,
      modelUrl(file)
    ]);
    expect(defaultModelBases(`https://custom.example.com/m, ${PPOCR_MIRROR_BASE}`)).toEqual([
      'https://custom.example.com/m',
      PPOCR_MIRROR_BASE
    ]);
  });

  it('are the configured mirrors under bunko’s release names, then upstream', () => {
    const bases = configuredModelBases(
      ' https://models.example.com/ocr/, nonsense ,http://localhost:5180/m'
    );
    expect(bases).toEqual(['https://models.example.com/ocr', 'http://localhost:5180/m']);
    expect(modelUrls(file, bases)).toEqual([
      'https://models.example.com/ocr/model_d.txt',
      'http://localhost:5180/m/model_d.txt',
      modelUrl(file)
    ]);
  });

  it('a mirror that fails or serves other bytes is passed over', async () => {
    const fetchImpl = vi.fn(async (url: string) =>
      url.startsWith('https://a.example.com')
        ? new Response('nope', { status: 404 })
        : url.startsWith('https://b.example.com')
          ? new Response(new TextEncoder().encode('other bytes'))
          : new Response(bytes)
    );
    const got = await loadModelFile(file, null, fetchImpl as unknown as typeof fetch, undefined, [
      'https://a.example.com/x',
      'https://b.example.com/x',
      'https://c.example.com/x'
    ]);
    expect([...got]).toEqual([...bytes]);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('says why when no source works', async () => {
    const fetchImpl = async () => new Response('nope', { status: 404 });
    await expect(
      loadModelFile(file, null, fetchImpl as unknown as typeof fetch, undefined, [
        'https://a.example.com/x'
      ])
    ).rejects.toThrow("Couldn't download model_d.txt (HTTP 404)");
  });
});

describe('the prebuilt bunko-web package', () => {
  // Never edited here: rebuilt in mokuro-bunko and copied whole (SOURCE.json).
  it('is byte-for-byte what SOURCE.json records', () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), 'bunko-web');
    const source = JSON.parse(readFileSync(join(dir, 'SOURCE.json'), 'utf8')) as {
      sha256: Record<string, string>;
    };
    for (const [name, want] of Object.entries(source.sha256)) {
      const got = createHash('sha256')
        .update(readFileSync(join(dir, name)))
        .digest('hex');
      expect(got, name).toBe(want);
    }
  });
});
