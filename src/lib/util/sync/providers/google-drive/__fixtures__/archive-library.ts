import type { FakeDrive } from './fake-drive';

/** A library of archives alone, with everything that lies about in real ones. */
export function fillArchiveLibrary(drive: FakeDrive): void {
  for (const path of [
    'volume-data.json',
    'profiles.json',
    'cover.jpg',
    'Series A/Vol 1.cbz',
    'Series A/Vol 1.mokuro',
    'Series A/Vol 1.webp',
    'Series A/Vol 2.CBZ',
    'Series A/series.json',
    'Series A/catalog.json',
    'Series A/notes.txt',
    // Archives a folder deeper, with their covers and other images.
    'Series A/Extras/a.cbz',
    'Series A/Extras/a.jpg',
    'Series A/Extras/art.png',
    'Series A/Extras/a.mokuro.gz',
    'Group/Series B/Vol 1.cbz',
    'Group/Series B/Vol 1.webp',
    'Group/Series B/series.json',
    'Group/Series A/Vol 9.cbz',
    'Series C/Old/a.cbr',
    'Series C/Old/a.jpg',
    'history/device-1/device.json',
    'history/device-1/2026-10.events'
  ]) {
    drive.file(path);
  }
  drive.folder('Series A/Empty');
  // Two archives of one path: the first listed is the one `get()` answers with.
  drive.fileIn(drive.folder('Series A'), 'Vol 1.cbz', { size: '20' });
}

/** The cache's listing of it, `path id size` per file: what no page folder rule may change. */
export const ARCHIVE_LISTING: [key: string, files: string[]][] = [
  [
    'Series A',
    [
      'Series A/Vol 1.cbz n5 10',
      'Series A/Vol 2.CBZ n8 10',
      'Series A/Vol 9.cbz n23 10',
      'Series A/Vol 1.cbz n33 20',
      'Series A/Vol 1.mokuro n6 10',
      'Series A/Vol 1.webp n7 10',
      'Series A/series.json n9 10',
      'Series A/catalog.json n10 10'
    ]
  ],
  ['Extras', ['Extras/a.cbz n13 10', 'Extras/a.jpg n14 10', 'Extras/a.mokuro.gz n16 10']],
  [
    'Series B',
    ['Series B/Vol 1.cbz n19 10', 'Series B/Vol 1.webp n20 10', 'Series B/series.json n21 10']
  ],
  ['mokuro-reader', ['mokuro-reader/cover.jpg n3 10']],
  ['Old', ['Old/a.jpg n27 10']],
  ['volume-data.json', ['volume-data.json n1 10']],
  ['profiles.json', ['profiles.json n2 10']],
  ['history', ['history/device-1/device.json n30 10', 'history/device-1/2026-10.events n31 10']]
];
