import type { Page } from '@playwright/test';
import { archived, exploded, pageImage, ROOT } from './streaming';
import type { WebDavStub } from './webdav-stub';

/**
 * Every delete and rename the cloud manager offers, tried on a series that
 * holds the page folder `Vol 1`.
 */

type Call = [method: string, ...args: unknown[]];

export interface Operation {
  name: string;
  /** A method of the cloud manager and its arguments. */
  run: (series: string) => Call;
  /** Is there a `Vol 1.cbz` afterwards? */
  archiveAfter: boolean;
  /** What it is refused with; null = it runs. */
  answer: RegExp | null;
}

interface Kind {
  kind: string;
  /** Is there an archive of `Vol 1` too? */
  withArchive: boolean;
  operations: Operation[];
}

/** `provider`: as the messages name it. */
export function operationsOn(provider: 'WebDAV' | 'Local Folder'): Kind[] {
  const noVolumeRename = new RegExp(
    `has a page folder in ${provider}, which the reader cannot rename yet`
  );
  const noSeriesRename = new RegExp(`has page folders in ${provider}\\. Rename the folder there`);
  const taken = new RegExp(`A page folder in ${provider} already uses the name 'Vol 1'`);

  const onBoth: Operation[] = [
    {
      name: 'delete the volume',
      run: (series) => ['deleteManagedVolume', series, 'Vol 1'],
      archiveAfter: false,
      answer: null
    },
    {
      name: 'delete the series',
      run: (series) => ['deleteSeriesFolder', series],
      archiveAfter: true,
      answer: null
    },
    {
      name: 'rename the volume',
      run: (series) => ['renameVolume', series, 'Vol 1', series, 'Vol 9'],
      archiveAfter: true,
      answer: noVolumeRename
    },
    {
      name: 'rename the volume, replacing',
      run: (series) => [
        'renameVolume',
        series,
        'Vol 1',
        series,
        'Vol 9',
        undefined,
        { overwrite: true }
      ],
      archiveAfter: true,
      answer: noVolumeRename
    },
    {
      name: 'move the volume into another series',
      run: (series) => ['renameVolume', series, 'Vol 1', 'Elsewhere', 'Vol 1'],
      archiveAfter: true,
      answer: noVolumeRename
    },
    {
      name: 'rename the series',
      run: (series) => ['renameSeries', series, series + ' new'],
      archiveAfter: true,
      answer: noSeriesRename
    },
    {
      name: 'rename the series volume by volume',
      run: (series) => [
        'renameSeries',
        series,
        series + ' new',
        [{ volumeUuid: 'x', volumeTitle: 'Vol 1' }],
        { overwrite: true }
      ],
      archiveAfter: true,
      answer: noSeriesRename
    }
  ];
  const onFolder = onBoth.map((operation) => ({ ...operation, archiveAfter: false }));
  onFolder[0].answer = new RegExp(
    `This volume is a page folder\\. Delete it in ${provider} itself\\.`
  );

  /** The archive `Vol 2` beside it, or another series, put in its place. */
  const ontoFolder: Operation[] = [
    {
      name: 'rename another volume to its name',
      run: (series) => ['renameVolume', series, 'Vol 2', series, 'Vol 1'],
      archiveAfter: false,
      answer: taken
    },
    {
      name: 'rename another volume to its name, replacing',
      run: (series) => [
        'renameVolume',
        series,
        'Vol 2',
        series,
        'Vol 1',
        undefined,
        { overwrite: true }
      ],
      archiveAfter: false,
      answer: taken
    },
    {
      name: 'rename another volume to one its text would be a layer of',
      run: (series) => [
        'renameVolume',
        series,
        'Vol 2',
        series,
        'Vol 1.hayai',
        undefined,
        { overwrite: true }
      ],
      archiveAfter: false,
      answer: new RegExp(`A page folder in ${provider} already uses the name 'Vol 1\\.hayai'`)
    },
    {
      name: 'rename another series onto this one',
      run: (series) => [
        'renameSeries',
        'Source of ' + series,
        series,
        undefined,
        { overwrite: true }
      ],
      archiveAfter: false,
      answer: new RegExp(`page folder in ${provider}`)
    }
  ];

  return [
    { kind: 'folder and archive', withArchive: true, operations: onBoth },
    { kind: 'folder alone', withArchive: false, operations: onFolder },
    { kind: 'beside other archives', withArchive: false, operations: ontoFolder }
  ];
}

/** The message it was refused with, or null. */
export function runOperation(
  page: Page,
  run: Operation['run'],
  series: string
): Promise<string | null> {
  return page.evaluate(async ([method, ...args]) => {
    const { unifiedCloudManager } = await import('/src/lib/util/sync/unified-cloud-manager.ts');
    try {
      const manager = unifiedCloudManager as unknown as Record<
        string,
        (...args: unknown[]) => Promise<unknown>
      >;
      await manager[method](...args);
      return null;
    } catch (error) {
      return (error as Error).message;
    }
  }, run(series));
}

/** How many files {@link fill} gives the page folder `Vol 1`: four images and three beside it. */
export const FILES_OF_FOLDER = 7;

/** `Vol 1` as a folder with everything it may use, and `Vol 2`, which is none of its business. */
export function fill(
  stub: WebDavStub,
  series: string,
  { folder, archive }: { folder: boolean; archive: boolean }
) {
  if (archive) archived(stub, series, 'Vol 1', { pages: 3, cover: true });
  archived(stub, series, 'Vol 2', { pages: 3, cover: true, number: 1 });
  if (!folder) return;
  exploded(stub, series, 'Vol 1', { pages: 3, cover: true });
  const base = `${ROOT}/${series}/Vol 1`;
  const date = new Date().toUTCString();
  stub.file(`${base}.hayai.mokuro`, Buffer.from('{"pages":[]}'), date);
  // A page may be called like the cover of another volume.
  stub.file(`${base}/Vol 2.png`, pageImage(3), date);
}

/** The series `rename another series onto this one` takes. */
export const fillSource = (stub: WebDavStub, series: string) =>
  archived(stub, `Source of ${series}`, 'Vol 1', { pages: 3, cover: true, number: 2 });
