/**
 * MEGA's library read out of the tree megajs holds: pure, no request, no
 * provider state. One pass gives every folder its place in the library, so a
 * page costs one lookup and no string. What asks for one series, or the root,
 * goes down from the library's folders instead: an account can hold hundreds of
 * thousands of nodes, and a refresh asks for one series after another.
 *
 * Folders are told apart by NODE: MEGA can hold two of one path, and one full
 * folder must not lend its pages to an empty twin.
 */
import type {
  CloudFileMetadata,
  PageFile,
  PageFolder,
  RootListing,
  SeriesListing
} from '../../provider-interface';
import {
  evidenceBeside,
  evidenceInside,
  isImageName,
  isOtherFolder,
  isPageFolderCandidate,
  isPagePath,
  recogniseFolder,
  volumeNamesOf,
  type FolderRecognition
} from '../../page-folders';
import { isCbzFile, isRootConfigFile, isSidecarFile } from '../../syncable-file';
import { isHistoryFileName, isHistoryFilePath } from '#lib/reading-history/paths.js';

export const MOKURO_FOLDER = 'mokuro-reader';

/* eslint-disable @typescript-eslint/no-explicit-any -- megajs nodes are untyped */

/** A folder directly in a series folder, with everything below it. */
interface VolumeFolder {
  node: any;
  name: string;
  series: string;
  path: string;
  /**
   * The files inside, relative to it. Once a page was seen, further images are
   * left out: they change no answer, and a library can hold 200,000 of them
   * (see {@link MegaLibraryTree.recognise} for the exception).
   */
  inside: string[];
  pageSeen: boolean;
  recognised?: FolderRecognition;
}

/** Where a folder lies, relative to the `mokuro-reader` folder it is in. */
interface Place {
  path: string;
  /** 0 = the `mokuro-reader` folder itself, 1 = a series folder. */
  depth: number;
  volume: VolumeFolder | null;
  /** The path from {@link volume} down to here. */
  inVolume: string;
}

const join = (path: string, name: string) => (path ? `${path}/${name}` : name);
const seriesOf = (path: string) => path.split('/')[0];
const idOf = (node: any): string => node.nodeId || node.id || '';
const isoOf = (node: any): string | undefined =>
  node.timestamp ? new Date(node.timestamp * 1000).toISOString() : undefined;

class MegaLibraryTree {
  private readonly nodes: any[];
  private readonly places = new Map<any, Place | null>();
  private readonly live = new Map<any, boolean>();
  private readonly children = new Map<any, Set<any>>();
  private readonly volumes: VolumeFolder[] = [];
  /**
   * Libraries that lie in a folder of another one, by their place in that one. What
   * they hold is listed as theirs, so nothing else says that the folder has it.
   */
  readonly nested: string[] = [];

  /** `among`: the nodes to look at, when not at all of them. They keep the tree's order. */
  constructor(
    private readonly storage: { files?: Record<string, any>; trash?: any },
    among?: (nodes: any[]) => Set<any>
  ) {
    const nodes: any[] = Object.values(storage.files || {});
    const wanted = among?.(nodes);
    this.nodes = wanted ? nodes.filter((node) => wanted.has(node)) : nodes;
  }

  /** A deleted node stays in `storage.files`; only its parent forgets it. */
  private isLinked(node: any): boolean {
    const parent = node.parent;
    let children = this.children.get(parent);
    if (!children) this.children.set(parent, (children = new Set(parent.children ?? [])));
    return children.has(node);
  }

  /** In the user's drive: linked all the way up, and not into the Rubbish Bin. */
  private isLive(node: any): boolean {
    let live = this.live.get(node);
    if (live === undefined) {
      live =
        node !== this.storage.trash &&
        (!node.parent || (this.isLinked(node) && this.isLive(node.parent)));
      this.live.set(node, live);
    }
    return live;
  }

  /** Null for a folder that is in no live `mokuro-reader`; the nearest one counts. */
  private placeOf(folder: any): Place | null {
    if (!folder) return null;
    let place = this.places.get(folder);
    if (place === undefined) {
      place = this.findPlace(folder);
      this.places.set(folder, place);
    }
    return place;
  }

  private findPlace(folder: any): Place | null {
    if (!this.isLive(folder)) return null;
    if (folder.name === MOKURO_FOLDER && folder.directory) {
      const around = this.placeOf(folder.parent);
      if (around) this.nested.push(join(around.path, folder.name));
      return { path: '', depth: 0, volume: null, inVolume: '' };
    }
    const above = this.placeOf(folder.parent);
    if (!above) return null;
    const place = {
      path: folder.name ? join(above.path, folder.name) : above.path,
      depth: above.depth + 1,
      volume: above.volume,
      inVolume: above.volume ? join(above.inVolume, folder.name ?? '') : ''
    };
    if (place.depth === 2) {
      place.volume = {
        node: folder,
        name: folder.name ?? '',
        series: above.path,
        path: place.path,
        inside: [],
        pageSeen: false
      };
      this.volumes.push(place.volume);
    }
    return place;
  }

  /** The place of the folder a live file lies in. */
  private placeOfFile(file: any): Place | null {
    const place = this.placeOf(file.parent);
    return place && this.isLinked(file) ? place : null;
  }

  /**
   * Decide what every folder of a series folder is. `everyFile`: list all of
   * what is inside, for a caller that asks about subfolders of it.
   */
  recognise(everyFile = false): VolumeFolder[] {
    const beside = new Map<string, string[]>();
    for (const node of this.nodes) {
      if (node.directory) {
        this.placeOf(node); // an empty folder is known by nothing else
        continue;
      }
      const place = this.placeOfFile(node);
      const name: string = node.name || '';
      if (place?.depth === 1) {
        const names = beside.get(place.path);
        if (names) names.push(name);
        else beside.set(place.path, [name]);
      } else if (place?.volume) {
        const { volume } = place;
        if (volume.pageSeen && !everyFile && isImageName(name)) continue;
        const inside = join(place.inVolume, name);
        volume.inside.push(inside);
        volume.pageSeen ||= isPagePath(inside);
      }
    }
    const names = new Map([...beside].map(([series, list]) => [series, volumeNamesOf(list)]));
    const none = volumeNamesOf([]);
    for (const volume of this.volumes) {
      volume.recognised = isPageFolderCandidate(volume.path)
        ? recogniseFolder({
            ...evidenceInside(volume.inside),
            ...evidenceBeside(volume.name, names.get(volume.series) ?? none)
          })
        : 'hidden';
    }
    return this.volumes;
  }

  /**
   * The listed files, in the tree's order: of the whole library, or of the
   * folder `only`. After {@link recognise}, without the images of page folders.
   */
  files(only?: string): CloudFileMetadata[] {
    const files: CloudFileMetadata[] = [];
    for (const node of this.nodes) {
      if (node.directory) continue;
      const place = this.placeOf(node.parent);
      if (!place) continue;
      if (only !== undefined && place.path !== only && !place.path.startsWith(`${only}/`)) continue;
      const name: string = node.name || '';
      if (place.volume?.recognised === 'pages' && isImageName(name)) continue;
      const file = this.listedFile(node, place, name);
      if (file) files.push(file);
    }
    return files;
  }

  private listedFile(node: any, place: Place, name: string): CloudFileMetadata | null {
    const listed = isCbzFile(name) || isSidecarFile(name) || isRootConfigFile(name);
    if (!listed && !isHistoryFileName(name)) return null;
    if (!this.isLinked(node)) return null;
    const path = join(place.path, name);
    // A history name only counts at history/<device>/<file>: a stray
    // `device.json` in a series folder is not ours.
    if (!listed && !isHistoryFilePath(path)) return null;
    return {
      provider: 'mega',
      fileId: idOf(node),
      path,
      modifiedTime: isoOf(node) ?? new Date().toISOString(),
      size: node.size || 0
    };
  }

  root(): RootListing {
    const files: CloudFileMetadata[] = [];
    const folders = new Set<string>();
    for (const node of this.nodes) {
      const place = this.placeOf(node.parent);
      if (place?.depth !== 0) continue;
      if (!node.directory) {
        const file = this.listedFile(node, place, node.name || '');
        if (file) files.push(file);
      } else if (node.name && this.isLive(node)) {
        // As the listing groups its paths: by the first segment, although a
        // folder name may hold a `/` here.
        folders.add(seriesOf(node.name));
      }
    }
    return { files, folders: [...folders] };
  }
}

type MegaTreeSource = ConstructorParameters<typeof MegaLibraryTree>[0];

/** What lies directly in a `mokuro-reader` folder, whichever one, live or not. */
function inLibraryRoots(nodes: any[]): Set<any> {
  const found = new Set<any>();
  for (const node of nodes) {
    if (node.name !== MOKURO_FOLDER || !node.directory) continue;
    for (const child of node.children ?? []) found.add(child);
  }
  return found;
}

/** At least every node that can be in the folder `only` or beside it, by its name alone. */
function nodesFor(only: string): (nodes: any[]) => Set<any> {
  return (nodes) => {
    const found = new Set<any>();
    const waiting: any[] = [];
    for (const node of inLibraryRoots(nodes)) {
      const { name } = node;
      // A name may hold a `/`, and a folder without one adds nothing to a path.
      const matches = !name || `${name}/`.startsWith(`${only}/`) || only.startsWith(`${name}/`);
      if (node.directory && matches) waiting.push(node);
    }
    for (let next = waiting.pop(); next; next = waiting.pop()) {
      if (found.has(next)) continue;
      found.add(next);
      waiting.push(...(next.children ?? []));
    }
    return found;
  };
}

const treeFor = (storage: MegaTreeSource, only: string | undefined) =>
  new MegaLibraryTree(storage, only === undefined ? undefined : nodesFor(only));

/** What `listCloudVolumes` answers, or `listFolder` for the folder `only`. */
export function megaFiles(storage: MegaTreeSource, only?: string): CloudFileMetadata[] {
  return treeFor(storage, only).files(only);
}

export function megaRoot(storage: MegaTreeSource): RootListing {
  return new MegaLibraryTree(storage, inLibraryRoots).root();
}

/** The whole library, or the series folder `only`; twins of one path are all in it. */
export function megaLibrary(storage: MegaTreeSource, only?: string): SeriesListing {
  const tree = treeFor(storage, only);
  const volumes = tree
    .recognise(only?.includes('/'))
    .filter(({ series, path }) => only === undefined || series === only || path === only);
  const pageFolders = volumes
    .filter((volume) => volume.recognised === 'pages')
    .map(({ node, path, pageSeen }): PageFolder => {
      const modifiedTime = isoOf(node);
      return {
        provider: 'mega',
        folderId: idOf(node),
        path,
        ...(modifiedTime ? { modifiedTime } : {}),
        ...(pageSeen ? {} : { empty: true as const })
      };
    });
  return {
    files: tree.files(only),
    pageFolders,
    otherFolders: only === undefined ? [] : otherFolders(volumes, tree.nested, only)
  };
}

function otherFolders(volumes: VolumeFolder[], nested: string[], series: string): string[] {
  const names = new Set<string>();
  for (const path of nested) {
    if (path.startsWith(`${series}/`)) names.add(seriesOf(path.slice(series.length + 1)));
  }
  for (const { name, path, inside, recognised } of volumes) {
    // `series` itself, for a title with a `/`: its subfolders are the ones asked about.
    const subfolders = path === series ? subfoldersOf(inside) : new Map([[name, inside]]);
    for (const [folder, files] of subfolders) {
      const verdict = path === series ? 'hidden' : recognised!;
      if (isOtherFolder(folder, files, verdict)) names.add(folder);
    }
  }
  return [...names];
}

function subfoldersOf(inside: string[]): Map<string, string[]> {
  const subfolders = new Map<string, string[]>();
  for (const path of inside) {
    const [name, ...rest] = path.split('/');
    if (rest.length === 0) continue;
    subfolders.set(name, [...(subfolders.get(name) ?? []), rest.join('/')]);
  }
  return subfolders;
}

/** Every file below `folder`, relative to it, as a page: the caller sorts out which are. */
export function megaFilesBelow(folder: any): PageFile[] {
  const files: PageFile[] = [];
  const waiting: { node: any; prefix: string }[] = [{ node: folder, prefix: '' }];
  for (let next = waiting.pop(); next; next = waiting.pop()) {
    for (const child of next.node.children ?? []) {
      const name = next.prefix + (child.name ?? '');
      if (child.directory) {
        waiting.push({ node: child, prefix: `${name}/` });
        continue;
      }
      const modifiedTime = isoOf(child);
      const id = idOf(child);
      files.push({
        name,
        id,
        size: child.size || 0,
        ...(modifiedTime ? { modifiedTime } : {}),
        // Every overwrite is a new node, so the handle is the revision.
        revision: id
      });
    }
  }
  return files;
}
