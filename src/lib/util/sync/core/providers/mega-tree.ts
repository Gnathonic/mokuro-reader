/**
 * megajs links a node only to a parent it read before it, and MEGA promises no
 * order: link the rest, or a folder in the bin looks live and one in the
 * library looks absent.
 */
export function linkLateNodes(files: Record<string, any>, snapshot: any[]): void {
  for (const entry of snapshot) {
    const node = files[entry?.h];
    const parent = entry?.p ? files[entry.p] : undefined;
    if (node && parent && !node.parent && parent.children) {
      node.parent = parent;
      parent.children.push(node);
    }
  }
}

/** A look at where an upload landed: megajs asks again for 30 s at most, but a request can hang. */
const LOOK_TIMEOUT_MS = 35_000;

/**
 * Whether the SERVER has `folder`, or any folder it is in, in the Rubbish Bin.
 * A tree cannot say: the worker's follows no server changes, and the page's may
 * not have heard yet. A listing by id can: it is current, where a browser's full
 * listing is a saved copy, and small, the folder with only what is directly in it
 * (measured on MEGA, 2026-12-26). `undefined` when MEGA did not answer: no reason to
 * fail an upload, and none to remove what it replaces.
 */
export async function serverHasBinned(storage: any, folder: any): Promise<boolean | undefined> {
  const bin = storage.trash?.nodeId;
  const seen = new Set<string>([storage.root?.nodeId]);
  try {
    for (let at = folder?.nodeId; bin && at && !seen.has(at);) {
      seen.add(at);
      const asked = at;
      const response: any = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('no answer')), LOOK_TIMEOUT_MS);
        storage.api.request({ a: 'f', c: 1, n: asked }, (error: unknown, result: unknown) => {
          clearTimeout(timer);
          if (error) reject(error);
          else resolve(result);
        });
      });
      at = response?.f?.find((node: any) => node?.h === asked)?.p;
      if (at === bin) return true;
    }
  } catch (error) {
    console.warn('Could not check where the MEGA upload landed:', error);
    return undefined;
  }
  return false;
}
