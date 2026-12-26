import { formatArchiveSize } from './format-size';
import { progressTrackerStore } from './progress-tracker';

/**
 * Where on the bar each part of a download begins. The transfer is what takes the
 * time of a cloud download; from Local Folder it is over soon, and unpacking and
 * saving are most of the work.
 */
const FROM_CLOUD = { unpack: 80, besides: 92, save: 94 };
const FROM_DISK = { unpack: 30, besides: 75, save: 78 };

/** To draw every page takes a slow phone longer than to read it from Local Folder. */
const SHOWN_EVERY_MS = 250;

/**
 * The row of one download in the progress tracker: what is being done, and how
 * much of it. It never goes back, and never stands still without a word for
 * longer than a second or two.
 */
export function downloadRow(processId: string, local: boolean) {
  const from = local ? FROM_DISK : FROM_CLOUD;
  const verb = local ? 'Reading file...' : 'Downloading...';
  let reached = 0;
  let share = 0;
  let files = 0;
  let unpackFrom: number | undefined;
  let countedAt = -Infinity;
  let clock: ReturnType<typeof setInterval> | undefined;

  const stop = () => clearInterval(clock);
  const show = (progress: number, status: string) => {
    reached = Math.max(reached, progress);
    progressTrackerStore.updateProcess(processId, { progress: reached, status });
  };
  /** One of many steps. The last one is always shown. */
  const count = (done: number, of: number, progress: number, status: string) => {
    stop();
    const now = performance.now();
    if (done < of && now - countedAt < SHOWN_EVERY_MS) return;
    countedAt = now;
    show(progress, status);
  };
  /** A part that nobody can say the progress of counts its seconds. */
  const timed = (progress: number, status: string) => {
    stop();
    show(progress, status);
    let seconds = 0;
    clock = setInterval(() => show(progress, `${status} (${++seconds} s)`), 1000);
  };

  return {
    /** Bytes of the archive. A transfer that starts over waits until it is past its best. */
    arrived(loaded: number, total: number) {
      if (!(total > 0)) return show(0, verb);
      share = Math.max(share, Math.min(1, loaded / total));
      const words = local
        ? `${formatArchiveSize(share * total) || '0 KB'} of ${formatArchiveSize(total)}`
        : `${Math.round(share * 100)}%`;
      count(share, 1, share * from.unpack, `${verb} ${words}`);
    },
    /** From the start of the bar where nothing was read before it. Starts over when the disk gets full. */
    unpacked(done: number, of: number) {
      if (!(of > 0)) return;
      unpackFrom ??= reached;
      files = Math.max(files, done);
      count(
        files,
        of,
        unpackFrom + (files / of) * (from.besides - unpackFrom),
        `Unpacking... ${files} of ${of} files`
      );
    },
    /** The pages of a page folder: nothing to unpack. */
    pages(done: number, of: number) {
      count(
        done,
        of,
        (done / of) * from.besides,
        `${local ? 'Reading' : 'Downloading'}... ${done} of ${of} pages`
      );
    },
    /** Until a second try begins, which may be after other downloads. */
    waiting() {
      files = 0;
      timed(reached, 'Waiting to try again...');
    },
    besides: () => timed(from.besides, 'Loading text and cover...'),
    saving: () => timed(from.save, 'Saving...'),
    done() {
      stop();
      show(100, 'Download complete');
    },
    /** Whatever happens: the row is someone else's from here on. */
    stop
  };
}
