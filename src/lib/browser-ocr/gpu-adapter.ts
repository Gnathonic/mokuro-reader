/**
 * The WebGPU adapter, asked for more than once: Chrome on Windows has answered
 * "none" at once while its GPU process was still starting, and named the real
 * GPU on the next request. Worker-safe.
 */
export interface GpuAdapterLike {
  info?: { isFallbackAdapter?: boolean } & Record<string, unknown>;
  isFallbackAdapter?: boolean;
}

const PAUSES_MS = [300, 700];

export async function findGpuAdapter(
  gpu: { requestAdapter(): Promise<GpuAdapterLike | null> } | undefined = (
    globalThis.navigator as
      (Navigator & { gpu?: { requestAdapter(): Promise<GpuAdapterLike | null> } }) | undefined
  )?.gpu
): Promise<GpuAdapterLike | null> {
  if (!gpu) return null;
  for (const pause of [...PAUSES_MS, null]) {
    const adapter = await gpu.requestAdapter();
    if (adapter || pause === null) return adapter;
    await new Promise((resolve) => setTimeout(resolve, pause));
  }
  return null;
}
