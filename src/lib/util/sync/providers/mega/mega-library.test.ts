import { describe, expect, it } from 'vitest';
import { megaLibrary, megaRoot } from './mega-library';

interface Node {
  nodeId: string;
  name?: string;
  directory?: boolean;
  parent?: Node;
  children?: Node[];
  size?: number;
  timestamp: number;
}

/** A tree as megajs holds it: every node by its handle, linked both ways. */
function tree() {
  const files: Record<string, Node> = {};
  let count = 0;
  const add = (parent: Node | undefined, name: string | undefined, directory = false): Node => {
    const nodeId = `N${count++}`;
    const node: Node = { nodeId, name, parent, timestamp: 1_700_000_000 + count };
    if (directory) Object.assign(node, { directory, children: [] });
    else node.size = 10;
    parent?.children!.push(node);
    return (files[nodeId] = node);
  };
  const folder = (parent: Node | undefined, name?: string) => add(parent, name, true);
  const drive = folder(undefined, 'Cloud Drive');
  const trash = folder(undefined, 'Rubbish Bin');
  return { storage: { files, trash }, drive, trash, add, folder };
}

/** Two libraries of one account, with everything in them that is hard to place. */
function messy() {
  const t = tree();
  const library = t.folder(t.drive, 'mokuro-reader');
  const twin = t.folder(t.folder(t.drive, 'Old'), 'mokuro-reader');
  for (const root of [library, twin]) {
    t.add(root, 'volume-data.json');
    for (const name of ['A', 'B', 'A/B']) {
      const series = t.folder(root, name);
      t.add(series, 'Vol 1.mokuro');
      t.add(series, 'Vol 2.cbz');
      const pages = t.folder(series, 'Vol 1');
      for (let i = 1; i <= 3; i++) t.add(pages, `${i}.jpg`);
      t.add(t.folder(series, 'Extras'), 'Side.cbz');
      t.add(t.folder(series, 'Notes'), 'readme.txt');
      t.folder(series, 'Vol 3');
    }
  }
  const [a] = library.children!.filter(({ name }) => name === 'A');
  t.add(t.folder(a, 'mokuro-reader'), 'Stray.cbz');
  t.add(t.folder(t.folder(library), 'A'), 'Unnamed above.cbz');
  t.add(t.folder(t.trash, 'mokuro-reader'), 'Gone.cbz');
  // Deleted: in the list of files, and no child of its folder any more.
  t.add(a, 'Deleted.cbz');
  a.children!.pop();
  return { ...t, library, twin };
}

describe('one series of the tree', () => {
  it.each(['A', 'B', 'A/B', 'A/Vol 1', 'A/Extras', 'Vol 1', 'Nowhere'])(
    '%s: what the whole library holds of it, in the same order',
    (only) => {
      const { storage } = messy();
      const whole = megaLibrary(storage);
      const inside = ({ path }: { path: string }) => path === only || path.startsWith(`${only}/`);
      const scoped = megaLibrary(storage, only);
      expect(scoped.files).toEqual(whole.files.filter(inside));
      expect(scoped.pageFolders).toEqual(
        whole.pageFolders.filter(({ path }) => path === only || path.split('/')[0] === only)
      );
    }
  );

  it('looks at no node of another series, however large the account', () => {
    const { storage, library, folder, add } = messy();
    const other = folder(folder(library, 'Long'), 'Vol 1');
    const looked: string[] = [];
    for (let i = 0; i < 50; i++) {
      const page = add(other, `${i}.jpg`);
      Object.defineProperty(page, 'parent', {
        get: () => {
          looked.push(page.nodeId);
          return other;
        }
      });
    }
    megaLibrary(storage, 'A');
    megaRoot(storage);
    expect(looked).toEqual([]);
    expect(megaLibrary(storage, 'Long').pageFolders).toHaveLength(1);
    expect(looked.length).toBeGreaterThan(0);
  });

  // Its files are listed under other names, so only this keeps the folder from being deleted whole.
  it.each([
    ['directly in it', [], 'mokuro-reader'],
    ['deeper', ['Vol 9', 'old'], 'Vol 9']
  ])('tells of a library that lies %s', (_, between, name) => {
    const { storage, drive, trash, add, folder } = tree();
    const root = folder(drive, 'mokuro-reader');
    const series = folder(root, 'Backup');
    add(series, 'Vol 1.cbz');
    expect(megaLibrary(storage, 'Backup').otherFolders).toEqual([]);
    const above = between.reduce((parent, next) => folder(parent, next), series);
    const nested = folder(above, 'mokuro-reader');
    add(folder(nested, 'Fate'), 'Vol 1.cbz');
    const listing = megaLibrary(storage, 'Backup');
    expect(listing.files.map(({ path }) => path)).toEqual(['Backup/Vol 1.cbz']);
    expect(listing.otherFolders).toEqual([name]);
    expect(megaLibrary(storage, 'Fate').otherFolders).toEqual([]);
    // Deleted by now.
    above.children!.pop();
    trash.children!.push(nested);
    nested.parent = trash;
    expect(megaLibrary(storage, 'Backup').otherFolders).toEqual([]);
  });

  it('the root: its own files, and its folders by their first segment', () => {
    const { storage } = messy();
    const { files, folders } = megaRoot(storage);
    // One library folder lies inside a series of the other: the nearest one counts.
    expect(files.map(({ path }) => path)).toEqual([
      'volume-data.json',
      'volume-data.json',
      'Stray.cbz'
    ]);
    expect(folders).toEqual(['A', 'B']);
  });
});
