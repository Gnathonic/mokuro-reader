/** What Chrome's `FileSystemSyncAccessHandle.write` returns, unthrown, when the disk is full. */
export const CHROME_NO_SPACE = 4294967288;

export type Answer = number | 'throws';

/**
 * An origin-private file system whose files answer each write as `answers`
 * says, in order; the last answer stays. `Infinity` is all of what was given,
 * `'throws'` the error other browsers report a full disk with.
 */
export function fullDisk(...answers: Answer[]) {
  if (answers.length === 0) answers = [CHROME_NO_SPACE];
  const wrote: { bytes: number[]; at: number }[] = [];
  const removed: string[] = [];
  const handle = {
    truncate: () => {},
    flush: () => {},
    close: () => {},
    write: (bytes: Uint8Array, { at }: { at: number }) => {
      wrote.push({ bytes: [...bytes], at });
      const answer = answers.length > 1 ? answers.shift()! : answers[0];
      if (answer === 'throws') throw new DOMException('No space available', 'QuotaExceededError');
      return answer === Infinity ? bytes.byteLength : answer;
    }
  };
  const directory = {
    getDirectoryHandle: async () => directory,
    getFileHandle: async () => ({ createSyncAccessHandle: async () => handle }),
    removeEntry: async (name: string) => void removed.push(name)
  };
  return { directory, wrote, removed };
}
