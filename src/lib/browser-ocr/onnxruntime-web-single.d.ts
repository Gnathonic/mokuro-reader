// The pinned single-thread build declares modules under its original npm
// name. Describe the shared inference API and its older filename-based URLs.
declare module 'onnxruntime-web-single/wasm' {
  export { InferenceSession, Tensor } from 'onnxruntime-web/wasm';
  export const env: {
    logLevel: string;
    wasm: { numThreads: number; wasmPaths: Record<string, string> };
  };
}
