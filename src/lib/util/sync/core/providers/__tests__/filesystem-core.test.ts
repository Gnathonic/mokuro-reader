import { describe, expect, it, vi } from 'vitest';
import { filesystemCore } from '../filesystem-core';

const MiB = 2 ** 20;

/**
 * A file that arrives in `pieces`, and says when it is read in any other way than whole.
 * `slice` gives its first byte, `changed`: refused, as the browser does by the file's date.
 */
function fileOf(
  pieces: Uint8Array<ArrayBuffer>[],
  { size, changed = false }: { size?: number; changed?: boolean } = {}
) {
  const file = new File(pieces, 'Vol 1.cbz');
  const stream = vi.fn(
    () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const piece of pieces) controller.enqueue(piece.slice());
          controller.close();
        }
      })
  );
  const slice = vi.fn(() => ({
    arrayBuffer: async () => {
      if (changed) throw new DOMException('changed', 'NotReadableError');
      return new ArrayBuffer(1);
    }
  }));
  Object.assign(file, { stream, slice, arrayBuffer: vi.fn() });
  if (size !== undefined) Object.defineProperty(file, 'size', { value: size });
  return { file, stream };
}

function sink() {
  const written: { at: number; bytes: Uint8Array }[] = [];
  return {
    write: (chunk: Uint8Array, at: number) => void written.push({ at, bytes: chunk.slice() }),
    bytes() {
      const out = new Uint8Array(written.reduce((sum, { bytes }) => sum + bytes.byteLength, 0));
      for (const { at, bytes } of written) out.set(bytes, at);
      return out;
    }
  };
}

describe('the archive of a Local Folder, in the worker', () => {
  const pieces = [new Uint8Array(2 * MiB).fill(1), new Uint8Array(MiB).fill(2)];

  it('is read once, from its start to its end', async () => {
    const { file, stream } = fileOf(pieces);
    const out = sink();
    const rest = await filesystemCore.downloadFile({
      fileId: 'S/Vol 1.cbz',
      credentials: { file },
      sink: out
    });
    expect(rest.byteLength).toBe(0);
    expect(out.bytes()).toEqual(new Uint8Array([...pieces[0], ...pieces[1]]));
    expect(stream).toHaveBeenCalledTimes(1);
    expect(file.arrayBuffer).not.toHaveBeenCalled();
    // One more, of a byte: has it changed since the read began?
    expect(file.slice).toHaveBeenCalledTimes(1);
  });

  it('says how many bytes were read, up to the last one', async () => {
    const told: [number, number][] = [];
    await filesystemCore.downloadFile({
      fileId: 'f',
      credentials: { file: fileOf(pieces).file },
      sink: sink(),
      onProgress: (loaded, total) => told.push([loaded, total])
    });
    expect(told.at(-1)).toEqual([3 * MiB, 3 * MiB]);
    expect(told.map(([loaded]) => loaded)).toEqual(
      told.map(([loaded]) => loaded).sort((a, b) => a - b)
    );
  });

  const UNREADABLE = 'Could not read all pages, so the volume was not added. Try again.';
  const download = (file: File, into = sink()) =>
    filesystemCore.downloadFile({ fileId: 'f', credentials: { file }, sink: into });

  it('is no download when it ends before its size', async () => {
    await expect(download(fileOf(pieces, { size: 4 * MiB }).file)).rejects.toThrow(UNREADABLE);
  });

  it('is no download when it was written anew meanwhile, however long it is now', async () => {
    await expect(download(fileOf(pieces, { changed: true }).file)).rejects.toThrow(UNREADABLE);
  });

  it('says one thing whatever the browser calls a read that fails', async () => {
    for (const error of [new TypeError('network error'), new DOMException('x', 'NotFoundError')]) {
      const { file, stream } = fileOf(pieces);
      stream.mockReturnValue(new ReadableStream({ start: (it) => it.error(error) }));
      await expect(download(file)).rejects.toThrow(UNREADABLE);
    }
  });

  it('passes on what is wrong with the place it goes to, and reads no further', async () => {
    const { file, stream } = fileOf(pieces);
    const cancel = vi.fn();
    stream.mockReturnValue(new ReadableStream({ pull: (it) => it.enqueue(pieces[1]), cancel }));
    const full = new DOMException('full', 'QuotaExceededError');
    const into = {
      ...sink(),
      write: () => {
        throw full;
      }
    };
    await expect(download(file, into)).rejects.toBe(full);
    expect(cancel).toHaveBeenCalled();
  });

  it('is no download without the file', async () => {
    await expect(
      filesystemCore.downloadFile({ fileId: 'f', credentials: {}, sink: sink() })
    ).rejects.toThrow('Missing');
  });
});
