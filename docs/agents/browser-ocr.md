# In-browser OCR: engine, backends, Auto

Part of the agent instructions for this repository: `CLAUDE.md` lists this file. Read it
in full before changing or reviewing code in this area. (Layers and sidecars of the result:
`ocr-layers.md`.)

### How a page is read

- `workers/browser-ocr-worker.ts` runs two pinned models with onnxruntime-web; everything
  between them is bunko's code (`browser-ocr/bunko-web`, vendored, never edited here).
- bunko batches only crops of EXACTLY equal width, because padding changes what the
  recognizer reads. So a manga page is one detector call and about 30 recognizer calls, most
  of one or two lines. Do not "optimize" this by padding.
- On WebGPU every recognizer call costs a round trip whatever its size (measured in Chrome on
  an RX 6500 XT: 1 line and 4 lines both about 20 ms, before the readbacks were packed). That
  is why a slow GPU loses to a fast CPU, why one WebGPU worker leaves the GPU mostly idle, and
  why the number of tensors read back matters more than their size.
- `ctc-fragment.ts` appends the CTC reduction to the recognizer's graph, with ONE output. The
  model file stays the pinned bytes (its sha256 is checked first). Never go back to several
  outputs or to reading the `[n, T, 19055]` probabilities.
- The runtime build follows the backend: `onnxruntime-web/webgpu` only for WebGPU,
  `onnxruntime-web/wasm` for CPU workers (half the size, starts 3-4 times faster, about 270 MB
  per worker in a pool instead of 450), `onnxruntime-web-single` (1.18, unshared memory) on
  iPhone and iPad.
- Loading order in `init` is a memory rule for iOS: the small detector's session compiles the
  runtime BEFORE the 21 MB recognizer is in memory.

### Auto (`tuning.ts`, `tuner.ts`, `engine.ts`)

- Whatever the settings leave on Auto (backend, worker count or both) is MEASURED, on the
  pages the run reads anyway. No page is read twice for it. Nothing is guessed from the GPU's
  name: browsers hide it, and it does not answer the question.
- `decidePool` is pure: speed table + limits → how many workers of each backend run now, and
  whether anything is left to try. First both backends read side by side with one worker each,
  then a backend is scaled (1, half, all of its limit) while a step brings at least 10%. A
  backend that could not win even at its full limit with ideal scaling is not scaled further. A backend with no rival (no GPU, or
  one chosen by hand) starts at half its limit. On a tie WebGPU stays: it leaves the
  CPU to the reader.
- Speed is work per time, not pages per time: `pageWork` (recognizer pixels plus the detector's
  share) predicts a CPU worker's page time within a few percent, so different pages compare.
- A page counts only if its worker had read one before (shaders, JIT), the backend's working
  workers stayed the same meanwhile, and the queue had not run dry.
- One exception: a CPU worker's FIRST page ends the comparison when the CPU would lose to the
  measured GPU even at twice that speed and with all its workers (`recordFirstCpuPage`). Where
  only one backend runs at a time, every page of that trial holds up the volume: 20 s a page
  against 4 to 5 s on a Quest 2. WebGPU's first page is never judged; it compiles the shaders.
- When the queue is empty, an idle worker of the other backend takes over a page that has
  already run twice as long as its own pages (`takeOverSlowPage`): a hopeless GPU held the last
  page of a volume for a minute. The time it ran counts as a sample of the slow backend.
- `poolLimits` is about memory and leaving half the hardware threads to the reader, never about
  speed.
- The table is per browser version, core count and GPU description, in localStorage
  (`mokuro-reader:browser-ocr-speed`), for 60 days. It keeps following the pages read, so a
  winner that gets slower loses its place. "Test again" in the settings clears it. Bump
  `SPEED_TABLE_VERSION` when the pipeline's speed changes.
- A WebGPU failure on a page moves the run to the CPU (interrupted pages are read again, CPU
  workers already running keep theirs). If fewer WebGPU workers had worked, later runs stop at
  that number (video memory); else Auto leaves WebGPU alone for a day. A backend chosen by hand
  is tried on every run. No adapter is not a failure to remember.
- Ask for the adapter through `findGpuAdapter` (`gpu-adapter.ts`), never once: Chrome on Windows
  answered null while its GPU process was starting and named the GPU on a later request, after
  1.5 to 5.4 s. A GPU that has not answered within 4 s is UNKNOWN (`undefined`), which matches the
  table stored for this browser; only `null` means there is none.
- WebGPU sessions use `storageBufferCacheMode: 'lazyRelease'`: about 300 MB of video memory per
  worker instead of 550, at the same speed or better.
- With low memory (phones, tablets, 4 GB or less) the two runtimes are never loaded at once.
  iPhone and iPad are not measured: one CPU worker is all that fits.

### Measuring

- Headless Chrome needs `--enable-features=Vulkan --use-angle=vulkan` for a real adapter on
  Linux with AMD. A software adapter says nothing about a GPU.
- Compare variants interleaved, page by page, and check the stored page JSON for byte
  equality: it was equal on WebGPU and WASM, and before and after the packed output, for every
  page compared.
