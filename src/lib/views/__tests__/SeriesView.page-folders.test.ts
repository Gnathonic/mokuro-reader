/**
 * The series page of a library with page folders: what its buttons take, and
 * what they say stays. With archives alone, none of it shows.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { derived, get, writable, type Writable } from 'svelte/store';
import { tick } from 'svelte';

type Listing = { files: Map<string, { path: string }[]>; pageFolders: Map<string, unknown[]> };
const h = vi.hoisted(() => ({
  currentSeries: null as never as Writable<unknown[]>,
  library: null as never as Writable<Listing>,
  records: null as never as Writable<Record<string, { progress: number; completed?: boolean }>>,
  /** The titles of the volumes drawn, in their order. */
  drawn: [] as string[],
  isReadOnly: false,
  queueSeriesVolumes: vi.fn(),
  queueSeriesVolumesForBackup: vi.fn(),
  backUpAsPageFolders: vi.fn(),
  deleteFiles: vi.fn(),
  promptConfirmation: vi.fn(),
  showSnackbar: vi.fn()
}));

vi.mock('#lib/catalog/index.js', () => ({
  catalog: writable([]),
  volumes: writable({}),
  currentSeries: (h.currentSeries = writable([]))
}));
vi.mock('#lib/settings/index.js', () => ({
  deleteVolume: vi.fn(),
  volumes: (h.records = writable({})),
  progress: derived(h.records, (all) =>
    Object.fromEntries(Object.entries(all).map(([id, { progress }]) => [id, progress]))
  ),
  settings: writable({})
}));
vi.mock('#lib/settings/reading-speed.js', () => ({
  personalizedReadingSpeed: writable({ isPersonalized: false, charsPerMinute: 0 })
}));
vi.mock('#lib/catalog/db.js', () => ({ db: {} }));
vi.mock('#lib/util/index.js', () => ({
  promptConfirmation: h.promptConfirmation,
  showSnackbar: h.showSnackbar,
  zipManga: vi.fn()
}));
vi.mock('#lib/util/snackbar.js', () => ({ showSnackbar: h.showSnackbar }));
vi.mock('#lib/util/hash-router.js', () => ({
  nav: { toCatalog: vi.fn(), toSeriesText: vi.fn() },
  routeParams: writable({ manga: 'One Piece' }),
  navigateBack: vi.fn()
}));
vi.mock('#lib/util/sync/cache-manager.js', () => {
  h.library = writable({ files: new Map(), pageFolders: new Map() });
  return {
    cacheManager: {
      library: h.library,
      getPageFolders: (series: string) => get(h.library).pageFolders.get(series) ?? []
    }
  };
});
const files = () => get(h.library).files;
vi.mock('#lib/util/sync/unified-cloud-manager.js', () => ({
  unifiedCloudManager: {
    deleteFiles: h.deleteFiles,
    get cloudFiles() {
      return { subscribe: (fn: (v: unknown) => void) => h.library.subscribe((l) => fn(l.files)) };
    },
    isFetching: writable(false),
    getDefaultProvider: () => ({ type: 'google-drive', name: 'Google Drive' }),
    getActiveProvider: () => ({ type: 'google-drive', name: 'Google Drive' }),
    getAllCloudVolumes: () => [...files().values()].flat(),
    getCloudVolumesBySeries: (series: string) => files().get(series) ?? [],
    resolveCloudFolderTitle: (series: string) => series,
    existsInCloud: (series: string, title: string) =>
      (files().get(series) ?? []).some((f) => f.path === `${series}/${title}.cbz`)
  }
}));
vi.mock('#lib/util/sync/index.js', () => ({
  providerManager: {
    status: {
      subscribe(fn: (v: unknown) => void) {
        fn({
          hasAnyAuthenticated: true,
          currentProviderType: 'webdav',
          providers: { webdav: { isAuthenticated: true, isReadOnly: h.isReadOnly } },
          needsAttention: false
        });
        return () => {};
      }
    }
  }
}));
vi.mock('#lib/util/sync/metadata-permissions.js', () => ({
  canDeleteSeriesOnServer: () => ({ allowed: true })
}));
vi.mock('#lib/util/backup-queue.js', () => ({
  backupQueue: { queueSeriesVolumesForBackup: h.queueSeriesVolumesForBackup }
}));
vi.mock('#lib/util/download-queue.js', () => ({
  downloadQueue: writable([]),
  queueSeriesVolumes: h.queueSeriesVolumes
}));
vi.mock('#lib/util/page-folder-upload.js', () => ({
  queuePageFolderBackup: vi.fn(),
  isBackedUpAsPages: ({ series_title, volume_title }: Record<string, string>) =>
    (get(h.library).pageFolders.get(series_title) ?? []).some(
      (f) => (f as { path: string }).path === `${series_title}/${volume_title}`
    )
}));
vi.mock('#lib/util/page-folder-controls.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('#lib/util/page-folder-controls.js')>()),
  backUpAsPageFolders: h.backUpAsPageFolders
}));
vi.mock('#lib/metadata/store.js', () => ({ seriesMetadataMap: writable(new Map()) }));
vi.mock('#lib/metadata/series-file-sync.js', () => ({ reconcileMissingMetadataFiles: vi.fn() }));
vi.mock('#lib/metadata/series-open.js', () => ({ openSeries: vi.fn(async () => {}) }));
vi.mock('#lib/catalog/server-ocr-queue.js', () => ({ followSeriesQueue: async () => () => {} }));
vi.mock('#lib/components/Series/SeriesMetadataBar.svelte', () => ({ default: () => ({}) }));
vi.mock('#lib/components/VolumeItem.svelte', () => ({
  default: (_anchor: unknown, { volume }: { volume: { volume_title: string } }) => {
    h.drawn.push(volume.volume_title);
    return {};
  }
}));
vi.mock('#lib/components/PlaceholderVolumeItem.svelte', () => ({ default: () => ({}) }));

import SeriesView from '../SeriesView.svelte';
import { ProviderError } from '#lib/util/sync/provider-interface.js';
import type { VolumeMetadata } from '#lib/types/index.js';

const folderOf = (title: string) => {
  const path = `One Piece/${title}`;
  return { provider: 'google-drive' as const, folderId: path, path };
};
function volume(title: string, overrides: Partial<VolumeMetadata> = {}): VolumeMetadata {
  return {
    volume_uuid: `uuid-${title}`,
    series_uuid: 'series-uuid',
    series_title: 'One Piece',
    volume_title: title,
    mokuro_version: '1.0',
    page_count: 10,
    character_count: 100,
    page_char_counts: [100],
    ...overrides
  } as VolumeMetadata;
}
const archived = (title: string, o: Partial<VolumeMetadata> = {}) =>
  volume(title, {
    metadata_only: true,
    cloudProvider: 'google-drive',
    cloudFileId: title,
    cloudPath: `One Piece/${title}.cbz`,
    ...o
  });
const streamed = (title: string, o: Partial<VolumeMetadata> = {}) =>
  volume(title, { metadata_only: true, cloudPageFolder: folderOf(title), ...o });

function list(names: string[], folders: string[] = []) {
  h.library.set({
    files: new Map(
      names.length
        ? [['One Piece', names.map((n, i) => ({ fileId: `${i}`, path: `One Piece/${n}` }))]]
        : []
    ),
    pageFolders: new Map(folders.length ? [['One Piece', folders.map(folderOf)]] : [])
  });
}
async function show(volumes: VolumeMetadata[]) {
  h.currentSeries.set(volumes);
  const { container } = render(SeriesView);
  await tick();
  await tick();
  return container;
}
const byText = (c: HTMLElement, text: string) =>
  [...c.querySelectorAll('button, span')].find((el) => el.textContent?.trim() === text) as
    HTMLElement | undefined;
/** Flowbite's popper opens the menu on mousedown, a few ticks later. */
async function openMenu(container: HTMLElement) {
  await fireEvent.mouseDown(container.querySelector('#series-menu')!);
  await waitFor(() => expect(container.textContent).toContain('View Series Text'), {
    timeout: 15_000
  });
}
// Opening that popper takes seconds in jsdom on a busy machine.
vi.setConfig({ testTimeout: 20_000 });
// jsdom has no Popover API, which that popper calls.
const popoverMethods = ['showPopover', 'hidePopover', 'togglePopover'] as const;
const stubbed = popoverMethods.filter((name) => typeof HTMLElement.prototype[name] !== 'function');
beforeAll(() => {
  for (const name of stubbed) {
    Object.defineProperty(HTMLElement.prototype, name, { configurable: true, value: () => {} });
  }
});
afterAll(() => {
  for (const name of stubbed) {
    delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
  }
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  h.isReadOnly = false;
  list([]);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('unread first', () => {
  it('counts a streamed volume as read by its flag alone', async () => {
    const at = (progress: number, completed = false) => ({ progress, completed });
    h.records.set({
      'uuid-1': at(9),
      'uuid-2': at(10),
      'uuid-3': at(3, true),
      'uuid-4': at(9),
      'uuid-5': at(1)
    });
    h.drawn = [];
    await show([streamed('1'), streamed('2'), streamed('3'), volume('4'), volume('5')]);
    h.records.set({});
    // Those not installed are drawn below the others, each group in the series' order.
    expect(h.drawn.slice(0, 5)).toEqual(['5', '4', '1', '2', '3']);
  });
});

describe('Download all', () => {
  it('takes archives and page folders, and no marker of an earlier listing', async () => {
    const marker = { account_scope: 'x', provider: 'google-drive' as const, path: 'One Piece/3' };
    const volumes = [
      volume('0'),
      archived('1'),
      streamed('2'),
      volume('3', { metadata_only: true, stream: marker })
    ];
    const container = await show(volumes);
    await fireEvent.click(byText(container, 'Download all')!);
    await waitFor(() => expect(h.queueSeriesVolumes).toHaveBeenCalledTimes(1));
    const queued = h.queueSeriesVolumes.mock.calls[0][0] as VolumeMetadata[];
    expect(queued.map((v) => v.volume_title).sort()).toEqual(['1', '2']);
  });
});

describe('backing a series up', () => {
  it('leaves out what is there as pages', async () => {
    list([], ['1']);
    const container = await show([volume('1'), volume('2')]);
    await fireEvent.click(byText(container, 'Backup remaining')!);
    const queued = h.queueSeriesVolumesForBackup.mock.calls[0][0] as VolumeMetadata[];
    expect(queued.map((v) => v.volume_title)).toEqual(['2']);
  });

  it('offers no backup once every volume is there, as pages or as an archive', async () => {
    list(['2.cbz'], ['1']);
    const container = await show([volume('1'), volume('2')]);
    expect(container.textContent).not.toMatch(/Backup (remaining|to)/);
  });

  it('as page folders: the installed volumes that have none, an archive or not', async () => {
    list(['2.cbz'], ['1']);
    const container = await show([volume('1'), volume('2'), volume('3'), archived('4')]);
    await openMenu(container);
    await fireEvent.click(byText(container, 'Back up as page folders')!);
    const asked = h.backUpAsPageFolders.mock.calls[0][0] as VolumeMetadata[];
    expect(asked.map((v) => v.volume_title)).toEqual(['2', '3']);
  });

  it('an account that may only read is not asked to', async () => {
    h.isReadOnly = true;
    list(['1.cbz']);
    const container = await show([volume('1')]);
    await openMenu(container);
    expect(container.textContent).not.toContain('page folder');
  });
});

describe('deleting a series from the cloud', () => {
  it('says which volumes stay there', async () => {
    list(['1.cbz', '2.mokuro'], ['2']);
    const container = await show([volume('1'), volume('2')]);
    await openMenu(container);
    await fireEvent.click(byText(container, 'Delete from Google Drive')!);
    expect(h.promptConfirmation.mock.calls[0][0]).toBe(
      'Delete One Piece from Google Drive? 1 volume stored as a page folder stays in Google Drive. Delete it there.'
    );
  });

  it('with archives alone asks what it always asked', async () => {
    list(['1.cbz']);
    const container = await show([volume('1')]);
    await openMenu(container);
    await fireEvent.click(byText(container, 'Delete from Google Drive')!);
    expect(h.promptConfirmation.mock.calls[0][0]).toBe('Delete One Piece from Google Drive?');
  });

  it('is not offered for page folders alone', async () => {
    list(['1.mokuro'], ['1']);
    let container = await show([volume('1')]);
    await openMenu(container);
    expect(container.textContent).not.toContain('Delete from');
    cleanup();

    const placeholder = { isPlaceholder: true, metadata_only: undefined };
    container = await show([streamed('1', placeholder)]);
    expect(container.querySelector('#placeholder-series-menu')).toBeNull();
    cleanup();
    container = await show([streamed('1', placeholder), archived('2', placeholder)]);
    expect(container.querySelector('#placeholder-series-menu')).not.toBeNull();
  });
});

describe('duplicates in the cloud', () => {
  it('are never offered for cleaning when a page folder uses them', async () => {
    localStorage.setItem('series-view-mode', 'list');
    const twice = ['1.mokuro', '1.mokuro', '2.cbz', '2.cbz'];
    list(twice, ['1']);
    const container = await show([volume('1'), volume('2')]);
    expect(container.textContent).toContain('Duplicates found in Google Drive (1)');
    localStorage.removeItem('series-view-mode');
  });

  it('are not a file that is listed twice', async () => {
    localStorage.setItem('series-view-mode', 'list');
    const file = { fileId: 'x', path: 'One Piece/2.cbz' };
    h.library.set({ files: new Map([['One Piece', [file, { ...file }]]]), pageFolders: new Map() });
    const container = await show([volume('2')]);
    expect(container.textContent).not.toContain('Duplicates found');
    localStorage.removeItem('series-view-mode');
  });

  const refused = "'2' is not there any more in Google Drive. Nothing was deleted. Look again.";
  it.each([
    ['how many went', async () => ({ succeeded: 1, failed: 0 }), 'Cleaned up 1 duplicate(s)'],
    ['how many did not', async () => ({ succeeded: 1, failed: 2 }), 'Cleaned up 1, 2 failed'],
    [
      'a refusal as its sentence',
      () => Promise.reject(new ProviderError(refused, 'google-drive', 'LISTING_FAILED')),
      refused
    ],
    [
      'that it failed',
      () => Promise.reject(new Error('Network')),
      'Failed to clean up the duplicates'
    ]
  ])('cleaning says %s', async (_what, answer, said) => {
    localStorage.setItem('series-view-mode', 'list');
    h.deleteFiles.mockImplementation(answer);
    list(['2.cbz', '2.cbz'], []);
    const container = await show([volume('2')]);
    const remove = [...container.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Clean Duplicates')
    )!;
    await fireEvent.click(remove);
    await h.promptConfirmation.mock.calls[0][1]();
    expect(h.deleteFiles.mock.calls).toEqual([
      [[expect.objectContaining({ path: 'One Piece/2.cbz' })]]
    ]);
    expect(h.showSnackbar.mock.calls).toEqual([[said]]);
    localStorage.removeItem('series-view-mode');
  });
});
