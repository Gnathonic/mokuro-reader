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
