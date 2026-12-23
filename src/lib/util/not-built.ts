/** The body of a streaming function another work package fills in. Remove with the last use. */
export function notBuilt(name: string): never {
  throw new Error(`${name} is not built yet`);
}
