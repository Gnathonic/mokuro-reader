/**
 * A picked file that stops being readable: every read reaching past `from`
 * fails with `error` (what a browser does once the file on disk changed), or
 * just ends there when no error is given. The ZIP directory at the end (reads of
 * the last 4 KiB, or up to the very end) stays readable, as it was when the
 * archive was opened.
 */
export function failingAfter(
  bytes: Uint8Array<ArrayBuffer>,
  from: number,
  error?: string,
  { alsoReadable = (_start: number, _end: number): boolean => false } = {}
): File {
  const file = new File([bytes], 'x.cbz', { lastModified: 1_700_000_000_000 });
  const readable = (start: number, end: number) =>
    end <= from || end === bytes.length || start >= bytes.length - 4096 || alsoReadable(start, end);
  const slice = (start = 0, end = bytes.length): Blob => {
    const from_ = Math.min(start < 0 ? bytes.length + start : start, bytes.length);
    const to = Math.min(end < 0 ? bytes.length + end : end, bytes.length);
    const whole = readable(from_, to);
    const boom = () => new DOMException('The file could not be read', error);
    const blob = new Blob([bytes.slice(from_, whole ? to : Math.max(from_, Math.min(from, to)))]);
    const read = async () => {
      if (!whole && error) throw boom();
      return bytes.slice(from_, whole ? to : Math.max(from_, Math.min(from, to))).buffer;
    };
    Object.defineProperties(blob, {
      size: { value: to - from_ },
      arrayBuffer: { value: read },
      stream: {
        value: () =>
          new ReadableStream<Uint8Array>({
            async start(controller) {
              try {
                const data = new Uint8Array(await read());
                if (data.byteLength > 0) controller.enqueue(data);
                controller.close();
              } catch (e) {
                controller.error(e);
              }
            }
          })
      },
      slice: { value: (a = 0, b = to - from_) => slice(from_ + a, Math.min(from_ + b, to)) }
    });
    return blob;
  };
  Object.defineProperty(file, 'slice', { value: slice });
  return file;
}

/** A picked file of which no byte can be read any more once `gone()` says so. */
export function goneWhen(gone: () => boolean, content: BlobPart, name: string, type = ''): File {
  const file = new File([content], name, { type });
  const slice = file.slice.bind(file);
  const read = file.arrayBuffer.bind(file);
  const arrayBuffer = async () => {
    if (gone()) throw new DOMException('The file could not be read', 'NotReadableError');
    return read();
  };
  return Object.defineProperties(file, {
    arrayBuffer: { value: arrayBuffer },
    slice: {
      value: (...range: number[]) => (gone() ? ({ arrayBuffer } as Blob) : slice(...range))
    }
  });
}
