/**
 * What is a page folder, as whole libraries: every provider must give the same
 * answer for the same tree. A provider's own tests list `files` + `folders`
 * their way and compare with `pages`, `nested` and `listed`.
 */
export interface PageFolderVector {
  name: string;
  /** Every file of the library, relative to `mokuro-reader`. */
  files: string[];
  /** Folders that hold no file. */
  emptyFolders?: string[];
  /** Page folders. */
  pages: string[];
  /** Folders of archives. */
  nested: string[];
  /**
   * What a provider that cannot see the inside without a look (OneDrive, WebDAV
   * in shallow mode) says before the folder was opened once, when it differs.
   */
  untilOpened?: { pages: string[]; nested: string[] };
}

export const PAGE_FOLDER_VECTORS: PageFolderVector[] = [
  {
    name: 'a .mokuro beside the folder',
    files: ['S/Vol 1/001.jpg', 'S/Vol 1/002.jpg', 'S/Vol 1.mokuro', 'S/Vol 1.webp'],
    pages: ['S/Vol 1'],
    nested: []
  },
  {
    name: 'a .mokuro.gz beside it, in another case',
    files: ['S/Vol 1/001.png', 'S/vol 1.MOKURO.GZ'],
    pages: ['S/Vol 1'],
    nested: []
  },
  {
    name: 'an image-only folder',
    files: ['S/Vol 1/001.avif', 'S/Vol 1/002.avif'],
    pages: ['S/Vol 1'],
    nested: []
  },
  {
    name: 'only a cover beside it: a folder of pages, and a folder of archives',
    files: ['S/Vol 1/001.jpg', 'S/Vol 1.jpg', 'S/Extras/a.cbz', 'S/Extras/a.jpg', 'S/Extras.jpg'],
    pages: ['S/Vol 1'],
    nested: ['S/Extras']
  },
  {
    name: 'archives deep inside, among images',
    files: ['S/Box/001.jpg', 'S/Box/x/y/z/Vol 1.CBZ'],
    pages: [],
    nested: ['S/Box']
  },
  {
    name: 'a .mokuro inside',
    files: ['S/Box/Vol 1.mokuro', 'S/Box/Vol 1/001.jpg'],
    pages: [],
    nested: ['S/Box']
  },
  {
    name: 'archives inside AND a .mokuro beside',
    files: ['S/Box/Vol 1.cbz', 'S/Box/001.jpg', 'S/Box.mokuro'],
    pages: [],
    nested: ['S/Box'],
    untilOpened: { pages: ['S/Box'], nested: [] }
  },
  {
    name: 'pages in plain subfolders, three deep at most',
    files: ['S/Vol 1/ch1/001.jpg', 'S/Vol 2/a/b/c/001.jpg', 'S/Vol 3/a/b/c/d/001.jpg'],
    pages: ['S/Vol 1', 'S/Vol 2'],
    nested: []
  },
  {
    name: 'empty and leftover folders',
    files: ['S/Notes/readme.txt', 'S/Vol 1.cbz'],
    emptyFolders: ['S/Empty'],
    pages: [],
    nested: []
  },
  {
    name: 'an upload that has just begun: the .mokuro is there, no page yet',
    files: ['S/Vol 1.mokuro'],
    emptyFolders: ['S/Vol 1'],
    pages: ['S/Vol 1'],
    nested: []
  },
  {
    name: 'ignored names, as the folder and inside it',
    files: [
      'S/@eaDir/001.jpg',
      'S/.thumbs/001.jpg',
      'S/__MACOSX/001.jpg',
      'S/_ocr/001.jpg',
      'S/#recycle/001.jpg',
      'S/Vol 1/@eaDir/001.jpg',
      'S/Vol 2/001.jpg',
      'S/Vol 2/__MACOSX/._Vol 2.cbz',
      '#recycle/Vol 1/001.jpg'
    ],
    pages: ['S/Vol 2'],
    nested: []
  },
  {
    name: 'a series whose name starts like an ignored one',
    files: ['.hack/Vol 1/001.jpg'],
    pages: ['.hack/Vol 1'],
    nested: []
  },
  {
    name: '"Vol 1.5" beside "Vol 1"',
    files: ['S/Vol 1.cbz', 'S/Vol 1.5/001.jpg', 'S/Vol 1.5.mokuro'],
    pages: ['S/Vol 1.5'],
    nested: []
  },
  {
    name: 'both copies of one volume',
    files: ['S/Vol 1.cbz', 'S/Vol 1/001.jpg', 'S/Vol 1.mokuro'],
    pages: ['S/Vol 1'],
    nested: []
  },
  {
    name: 'a leftover folder beside its archive: empty, or with junk only',
    files: [
      'S/Vol 1.cbz',
      'S/Vol 1.mokuro',
      'S/Vol 2.CBZ',
      'S/Vol 2.mokuro.gz',
      'S/Vol 2/Thumbs.db'
    ],
    emptyFolders: ['S/Vol 1'],
    pages: [],
    nested: []
  },
  {
    name: 'a folder of anything else beside an archive with its .mokuro: only pages make it a volume',
    files: [
      ...['1', '2', '3', '4'].flatMap((n) => [`S/Vol ${n}.cbz`, `S/Vol ${n}.mokuro`]),
      'S/Vol 1/Ch 1.cbz',
      'S/Vol 2/raw.zip',
      'S/Vol 3/notes.txt',
      'S/Vol 4/001.jpg',
      'S/Vol 4/credits.pdf'
    ],
    pages: ['S/Vol 4'],
    nested: ['S/Vol 1']
  },
  {
    name: 'books of other formats with their covers',
    files: ['cbr', 'zip', 'rar', '7z', 'pdf', 'epub'].flatMap((ext) => [
      `S/${ext}/Vol 1.${ext}`,
      `S/${ext}/Vol 1.jpg`
    ]),
    pages: [],
    nested: ['S/cbr', 'S/zip', 'S/rar', 'S/7z', 'S/pdf', 'S/epub']
  },
  {
    name: 'a stray document among the pages of a volume with a .mokuro beside it',
    files: ['S/Vol 1/001.jpg', 'S/Vol 1/credits.pdf', 'S/Vol 1.mokuro'],
    pages: ['S/Vol 1'],
    nested: []
  },
  {
    name: 'a volume whose name starts with a dot: only with its .mokuro, and never junk',
    files: [
      '.hack/.hack 01/001.jpg',
      '.hack/.hack 01.mokuro',
      '.hack/.hack 02/001.jpg',
      'S/@Home/001.jpg',
      'S/@Home.mokuro.gz',
      'S/@eaDir/001.jpg',
      'S/@eaDir.mokuro'
    ],
    pages: ['.hack/.hack 01', 'S/@Home'],
    nested: []
  },
  {
    name: 'trash and version folders where series are',
    files: [
      '.stversions/S/001.jpg',
      '.Trash/files/001.jpg',
      '.Trash-1000/files/001.jpg',
      '.Trashes/501/001.jpg',
      '.recycle/someone/001.jpg',
      '@Recycle/Vol 1/001.jpg',
      '$RECYCLE.BIN/S-1-5-21/001.jpg',
      '#snapshot/daily/001.jpg',
      'System Volume Information/x/001.jpg',
      'lost+found/x/001.jpg',
      'S/$RECYCLE.BIN/001.jpg'
    ],
    pages: [],
    nested: []
  },
  {
    name: 'a decomposed folder name beside a composed .mokuro',
    files: ['S/\u304b\u3099/001.jpg', 'S/\u304c.mokuro'],
    pages: ['S/\u304b\u3099'],
    nested: []
  },
  {
    name: 'too shallow, too deep, and reading history',
    files: ['001.jpg', 'X/001.jpg', 'history/dev/001.jpg', 'S/Vol 1/001.jpg'],
    pages: ['S/Vol 1'],
    nested: []
  }
];
