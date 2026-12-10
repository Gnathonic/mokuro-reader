/*
 * The device runner: the import tests for a browser nothing can automate
 * (Safari on an iPad or iPhone). `device.spec.ts` serves the reader with this
 * script in front of it; a person opens the page on the device, downloads the
 * test files, picks them ONCE, and the script does the rest — platform probes,
 * every import through the reader's own upload dialog, byte-for-byte checks of
 * what was stored, again after a page load — and posts each result back.
 *
 * Opened with `?auto=all` (or `shapes`, `sizes`) nobody picks anything: the page
 * fetches each case's files from the host into origin-private files and hands
 * the reader those — so opening the address is the whole job, by hand or by
 * whatever can open a URL on the device (`open -a Safari`, WebDriver). A
 * `&run=<anything new>` starts over from nothing, and the newest tab takes the
 * test over from an older one — so opening an address is also how to restart.
 *
 * Plain browser JavaScript, old-Safari friendly, no modules. The host prefixes
 * it with `const HOST = { tapWorkers, readStoredVolumes }` (`page-scripts.ts`).
 */
/* global HOST */
(() => {
  'use strict';
  if (window.top !== window || window.__importDevice) return;
  window.__importDevice = true;

  const KEY = 'import-device-test';
  const PROBE_DB = 'import-device-probe';
  /** Origin-private folder of the files an unattended run fetched (never the reader's own scratch folder). */
  const SOURCE_DIR = 'device-test-source';
  const AUTO = /[?&]auto=(all|shapes|sizes)\b/.exec(location.search);

  const RUN = /[?&]run=([\w.-]+)/.exec(location.search);

  // A reset asked for before the last load, or a run this browser has not seen:
  // delete everything BEFORE the reader opens its database. The run is kept in
  // the state itself, which is saved over and over: a key of its own, written
  // once while Safari sat behind a locked screen, was gone by the next load.
  let seenRun = null;
  try {
    seenRun = (JSON.parse(localStorage.getItem(KEY) || 'null') || {}).run || null;
  } catch {
    seenRun = null;
  }
  if (sessionStorage.getItem(KEY + ':reset') || (RUN && seenRun !== RUN[1])) {
    sessionStorage.removeItem(KEY + ':reset');
    localStorage.removeItem(KEY);
    indexedDB.deleteDatabase('mokuro_v3');
    indexedDB.deleteDatabase(PROBE_DB);
    if (navigator.storage && navigator.storage.getDirectory) {
      navigator.storage
        .getDirectory()
        .then((root) => root.removeEntry(SOURCE_DIR, { recursive: true }))
        .catch(() => {});
    }
  }

  // One tab runs the test. A newer one takes it over; the older one leaves, database connections and all.
  if (navigator.locks) {
    navigator.locks
      .request(KEY, { steal: true }, () => new Promise(() => {}))
      .catch((error) => {
        if (error && error.name === 'AbortError') location.replace('about:blank');
      });
  }

  HOST.tapWorkers();

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const MiB = 1024 * 1024;
  const errors = [];
  const note = (text) => {
    errors.push(String(text).slice(0, 300));
    if (errors.length > 30) errors.shift();
  };
  addEventListener('error', (event) => note(event.message));
  addEventListener('unhandledrejection', (event) =>
    note('unhandled: ' + ((event.reason && event.reason.message) || event.reason))
  );
  const nativeConsoleError = console.error;
  console.error = function () {
    note(Array.prototype.map.call(arguments, String).join(' '));
    return nativeConsoleError.apply(console, arguments);
  };

  /*
   * The reader makes its file input on the spot and clicks it. While files are
   * queued, that click is answered with them — the very File objects the device's
   * picker returned — instead of opening the picker again.
   */
  let queued = null;
  const nativeClick = HTMLInputElement.prototype.click;
  HTMLInputElement.prototype.click = function () {
    if (this.type === 'file' && queued && !this.hasAttribute('data-device-runner')) {
      const files = queued;
      queued = null;
      Object.defineProperty(this, 'files', { value: files, configurable: true });
      this.dispatchEvent(new Event('change'));
      return;
    }
    return nativeClick.call(this);
  };

  let manifest = null;
  let state = null;
  let busy = false;
  // A hidden page is throttled, behind a locked screen all but stopped: the record says when.
  document.addEventListener('visibilitychange', () => {
    if (manifest) void report('page', document.visibilityState, null, {});
  });
  const save = () => localStorage.setItem(KEY, JSON.stringify(state));

  // ---------------------------------------------------------------- panel

  const panel = document.createElement('div');
  const statusLine = document.createElement('div');
  const controls = document.createElement('div');
  const logBox = document.createElement('div');
  function style(element, rules) {
    for (const name in rules) element.style[name] = rules[name];
    return element;
  }
  function button(text, onClick) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = text;
    style(b, {
      margin: '4px 6px 4px 0',
      padding: '8px 12px',
      font: 'inherit',
      color: '#111',
      background: '#f4d35e',
      border: '0',
      borderRadius: '6px'
    });
    b.addEventListener('click', onClick);
    return b;
  }
  function link(text, href) {
    const a = document.createElement('a');
    a.textContent = text;
    a.href = href;
    a.setAttribute('download', '');
    style(a, { color: '#8ecae6', marginRight: '14px', textDecoration: 'underline' });
    return a;
  }
  function log(text) {
    const line = document.createElement('div');
    line.textContent = text;
    if (/^FAIL/.test(text)) line.style.color = '#ff8a80';
    if (/^PASS/.test(text)) line.style.color = '#b9f6ca';
    logBox.append(line);
    while (logBox.childNodes.length > 400) logBox.firstChild.remove();
    logBox.scrollTop = logBox.scrollHeight;
  }
  function status(text) {
    statusLine.textContent = text;
  }

  function buildPanel() {
    style(panel, {
      position: 'fixed',
      left: '0',
      right: '0',
      bottom: '0',
      maxHeight: '46vh',
      overflow: 'auto',
      zIndex: '2147483647',
      background: 'rgba(12,12,16,0.96)',
      color: '#eee',
      font: '13px/1.4 ui-monospace, Menlo, monospace',
      padding: '8px 10px',
      borderTop: '2px solid #f4d35e'
    });
    style(statusLine, { fontWeight: 'bold', marginBottom: '4px' });
    style(logBox, { maxHeight: '22vh', overflow: 'auto', whiteSpace: 'pre-wrap' });
    panel.append(statusLine, controls, logBox);
    document.body.append(panel);
    status('Import device test: starting…');
  }

  function fillControls() {
    controls.textContent = '';
    const downloads = document.createElement('div');
    downloads.append('1. Download, then unpack in Files (tap the zip): ');
    for (const set of manifest.sets) {
      downloads.append(link(set.name + '.zip (' + Math.round(set.bytes / MiB) + ' MiB)', set.url));
    }
    controls.append(downloads);

    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.setAttribute('data-device-runner', '');
    input.style.display = 'none';
    input.addEventListener('change', () => {
      const files = Array.prototype.slice.call(input.files || []);
      if (files.length) void run(files);
    });
    controls.append(input);
    controls.append(
      '2. ',
      button('Pick ALL files of an unpacked folder', () => {
        if (busy) return log('busy: wait for the current run');
        nativeClick.call(input);
      }),
      button('Verify what is stored', () => void verifyKept('on request')),
      button('Finish', () => {
        status('Finished: reported. ' + summary());
        void report('finished', 'session', null, { done: state.done });
      }),
      button('Reset', () => {
        sessionStorage.setItem(KEY + ':reset', '1');
        location.reload();
      })
    );
  }

  async function report(kind, id, ok, detail) {
    const line = {
      session: manifest ? manifest.session : null,
      device: state ? state.device : null,
      load: state ? state.loads : null,
      kind,
      id,
      ok,
      detail
    };
    let summary = '';
    try {
      summary = detail === undefined ? '' : ' ' + JSON.stringify(detail).slice(0, 220);
    } catch {
      summary = '';
    }
    log((ok === true ? 'PASS ' : ok === false ? 'FAIL ' : 'INFO ') + kind + ' ' + id + summary);
    try {
      await fetch('/__device/report', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(line)
      });
    } catch (error) {
      log('could not reach the host: ' + error);
    }
  }

  // ---------------------------------------------------------------- helpers

  const hex = (buffer) =>
    Array.prototype.map
      .call(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, '0'))
      .join('');
  async function sha256(blobOrBuffer) {
    const buffer =
      blobOrBuffer instanceof ArrayBuffer ? blobOrBuffer : await blobOrBuffer.arrayBuffer();
    return hex(await crypto.subtle.digest('SHA-256', buffer));
  }
  function withTimeout(promise, ms, label) {
    return Promise.race([
      promise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(label + ': nothing after ' + ms + ' ms')), ms)
      )
    ]);
  }
  async function until(find, ms, label) {
    const deadline = Date.now() + ms;
    for (;;) {
      const found = find();
      if (found) return found;
      if (Date.now() > deadline) throw new Error(label + ': not within ' + ms + ' ms');
      await sleep(50);
    }
  }
  const visible = (element) => !!element && element.getClientRects().length > 0;
  const buttonsIn = (selector) => Array.prototype.slice.call(document.querySelectorAll(selector));
  const dialogButton = (text) =>
    buttonsIn('dialog button').find(
      (b) => b.textContent.trim() === text && visible(b) && !b.disabled
    );
  function uploadNavButton() {
    return buttonsIn('nav button').find((b) => {
      const path = b.querySelector('svg path');
      return path && (path.getAttribute('d') || '').indexOf('M12 3a1 1 0 0 1 .7') === 0;
    });
  }

  function openDb(name, upgrade) {
    return new Promise((resolve, reject) => {
      const open = upgrade ? indexedDB.open(name, 1) : indexedDB.open(name);
      open.onupgradeneeded = () => {
        if (upgrade) upgrade(open.result);
        else open.transaction.abort();
      };
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error || new Error(name + ' could not be opened'));
    });
  }
  async function savedVolumeCount() {
    let db;
    try {
      db = await openDb('mokuro_v3');
    } catch {
      return 0;
    }
    try {
      if (!db.objectStoreNames.contains('volume_files')) return 0;
      return await new Promise((resolve) => {
        const request = db.transaction('volume_files').objectStore('volume_files').count();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => resolve(0);
      });
    } finally {
      db.close();
    }
  }
  /** Remove volumes behind the reader's back: a large case must not stay on the device. */
  async function deleteVolumes(titles) {
    const db = await openDb('mokuro_v3');
    try {
      const stores = ['volumes', 'volume_ocr', 'volume_files'];
      await new Promise((resolve, reject) => {
        const tx = db.transaction(stores, 'readwrite');
        const all = tx.objectStore('volumes').getAll();
        all.onsuccess = () => {
          for (const row of all.result) {
            if (titles.indexOf(String(row.volume_title)) < 0) continue;
            for (const store of stores) tx.objectStore(store).delete(row.volume_uuid);
          }
        };
        tx.oncomplete = () => resolve();
        tx.onerror = tx.onabort = () => reject(tx.error || new Error('delete aborted'));
      });
    } finally {
      db.close();
    }
  }

  /** What differs between what is stored and what a correct import stores. Empty = intact. */
  function differences(stored, expected) {
    const problems = [];
    const key = (p) => p.name + ' ' + p.size + ' ' + p.sha256;
    for (const want of expected) {
      const got = stored.find((v) => v.volumeTitle === want.volumeTitle);
      const label = want.volumeTitle;
      if (!got) {
        problems.push(label + ': not stored');
        continue;
      }
      if (got.seriesTitle !== want.seriesTitle)
        problems.push(label + ': series "' + got.seriesTitle + '"');
      if (want.volumeUuid && got.volumeUuid !== want.volumeUuid) problems.push(label + ': uuid');
      if (got.pageCount !== want.pages.length)
        problems.push(label + ': page_count ' + got.pageCount + ' of ' + want.pages.length);
      if (!got.hasThumbnail) problems.push(label + ': no thumbnail');
      if (want.hasOcr) {
        if (got.ocrPages !== want.pages.length)
          problems.push(label + ': OCR pages ' + got.ocrPages);
        if (got.characterCount !== want.characters)
          problems.push(label + ': characters ' + got.characterCount);
      } else if (got.mokuroVersion !== '') {
        problems.push(label + ': image-only volume has a mokuro version');
      }
      const have = got.pages
        .map((p) => key({ name: p.path.split('/').pop(), size: p.size, sha256: p.sha256 }))
        .sort();
      const need = want.pages.map(key).sort();
      const wrong = need.filter((k) => have.indexOf(k) < 0);
      if (wrong.length || have.length !== need.length) {
        const sample = got.pages.find((p) => /^unreadable/.test(p.sha256)) || got.pages[0];
        problems.push(
          label +
            ': ' +
            wrong.length +
            ' of ' +
            need.length +
            ' pages differ (stored ' +
            have.length +
            '); e.g. ' +
            (sample ? sample.path + ' ' + sample.size + ' ' + sample.sha256.slice(0, 60) : 'none')
        );
      }
    }
    return problems;
  }

  // ---------------------------------------------------------------- probes

  async function probeEnvironment() {
    const input = document.createElement('input');
    let estimate = null;
    try {
      estimate = await navigator.storage.estimate();
    } catch (error) {
      estimate = { error: String(error) };
    }
    let persist;
    try {
      persist = await withTimeout(navigator.storage.persist(), 3000, 'storage.persist()');
    } catch (error) {
      persist = String(error);
    }
    await report('environment', 'device', null, {
      userAgent: navigator.userAgent,
      secureContext: window.isSecureContext,
      touchPoints: navigator.maxTouchPoints,
      cores: navigator.hardwareConcurrency,
      deviceMemory: navigator.deviceMemory || null,
      screen: screen.width + 'x' + screen.height + '@' + devicePixelRatio,
      storage: estimate && { usage: estimate.usage, quota: estimate.quota, error: estimate.error },
      persist,
      auto: state.auto || null,
      origin: location.origin,
      visibility: document.visibilityState,
      directoryPicker: 'webkitdirectory' in input,
      originPrivateFiles: !!(navigator.storage && navigator.storage.getDirectory),
      decompressionStream: typeof DecompressionStream === 'function',
      bufferTransfer: typeof ArrayBuffer.prototype.transfer === 'function',
      serviceWorker: !!(navigator.serviceWorker && navigator.serviceWorker.controller)
    });
  }

  /** Does a stream's close() settle? Old WebKit builds left it pending after the output ended. */
  async function probeInflate() {
    if (typeof DecompressionStream !== 'function' || typeof CompressionStream !== 'function') {
      return report('probe', 'inflate-stream', null, { skipped: 'no DecompressionStream' });
    }
    const plain = new Uint8Array(4 * MiB);
    for (let at = 0; at < plain.length / 2; at += 65536) {
      crypto.getRandomValues(plain.subarray(at, at + 65536));
    }
    const expected = await sha256(plain.buffer);
    const packed = await new Response(
      new Blob([plain]).stream().pipeThrough(new CompressionStream('deflate-raw'))
    ).blob();
    const source = `
      self.onmessage = async (event) => {
        const { blob, rounds } = event.data;
        const out = { rounds, complete: 0, closedByEnd: 0, closedLater: 0, neverClosed: 0, errors: [], bytes: 0 };
        for (let round = 0; round < rounds; round++) {
          try {
            const stream = new DecompressionStream('deflate-raw');
            const writer = stream.writable.getWriter();
            const reader = stream.readable.getReader();
            let closed = false;
            (async () => {
              const input = blob.stream().getReader();
              for (;;) {
                const { done, value } = await input.read();
                if (done) break;
                await writer.write(value);
              }
              await writer.close();
              closed = true;
            })().catch((error) => out.errors.push('feed: ' + error));
            let total = 0;
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              total += value.byteLength;
            }
            out.bytes = total;
            if (total === event.data.size) out.complete++;
            if (closed) out.closedByEnd++;
            else {
              const deadline = Date.now() + 1500;
              while (!closed && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
              if (closed) out.closedLater++;
              else out.neverClosed++;
            }
          } catch (error) {
            out.errors.push(String(error));
          }
        }
        self.postMessage(out);
      };`;
    let result;
    try {
      const worker = new Worker(
        URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
      );
      result = await withTimeout(
        new Promise((resolve) => {
          worker.onmessage = (event) => resolve(event.data);
          worker.onerror = (event) => resolve({ errors: ['worker error: ' + event.message] });
          worker.postMessage({ blob: packed, rounds: 30, size: plain.length });
        }),
        120000,
        'inflate probe'
      );
      worker.terminate();
    } catch (error) {
      result = { errors: [String(error)] };
    }
    // The whole stream once more on this thread, by content.
    let hash = '';
    try {
      hash = await sha256(
        await new Response(
          packed.stream().pipeThrough(new DecompressionStream('deflate-raw'))
        ).arrayBuffer()
      );
    } catch (error) {
      hash = 'failed: ' + error;
    }
    result.contentIntact = hash === expected;
    await report(
      'probe',
      'inflate-stream',
      result.contentIntact && result.complete === result.rounds,
      result
    );
  }

  const scratchBytes = (size, index) => {
    const bytes = new Uint8Array(size);
    for (let i = 0; i < size; i++) bytes[i] = (i * 31 + index * 7) & 0xff;
    return bytes;
  };
  const SCRATCH_SIZES = [100000, 3000000, 2000000];
  /** The last scratch file outlives the session that stored it: see `verifyProbes`. */
  const KEPT = SCRATCH_SIZES.length - 1;

  /** Have a worker write origin-private scratch files; returns them as Files, or a reason. */
  async function writeScratchFiles() {
    if (!navigator.storage || !navigator.storage.getDirectory) return 'no origin-private files';
    const source = `
      self.onmessage = async (event) => {
        try {
          const root = await navigator.storage.getDirectory();
          for (const [index, size] of event.data.sizes.entries()) {
            const handle = await root.getFileHandle('device-probe-' + index + '.scratch', { create: true });
            const access = await handle.createSyncAccessHandle();
            const bytes = new Uint8Array(size);
            for (let i = 0; i < size; i++) bytes[i] = (i * 31 + index * 7) & 0xff;
            access.truncate(size);
            // Back to front, at explicit offsets: how entries inflated in parallel land.
            for (let at = Math.floor((size - 1) / 65536) * 65536; at >= 0; at -= 65536) {
              access.write(bytes.subarray(at, Math.min(size, at + 65536)), { at });
            }
            access.flush();
            access.close();
          }
          self.postMessage({ ok: true });
        } catch (error) {
          self.postMessage({ ok: false, error: String(error) });
        }
      };`;
    const worker = new Worker(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })));
    const wrote = await withTimeout(
      new Promise((resolve) => {
        worker.onmessage = (event) => resolve(event.data);
        worker.onerror = (event) => resolve({ ok: false, error: 'worker error: ' + event.message });
        worker.postMessage({ sizes: SCRATCH_SIZES });
      }),
      60000,
      'scratch worker'
    ).catch((error) => ({ ok: false, error: String(error) }));
    worker.terminate();
    if (!wrote.ok) return 'a worker could not write scratch files: ' + wrote.error;
    const root = await navigator.storage.getDirectory();
    const files = [];
    for (let index = 0; index < SCRATCH_SIZES.length; index++) {
      files.push(await (await root.getFileHandle('device-probe-' + index + '.scratch')).getFile());
    }
    return files;
  }

  async function putProbeBlobs(blobs) {
    const db = await openDb(PROBE_DB, (created) => created.createObjectStore('blobs'));
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction('blobs', 'readwrite');
        for (const name in blobs) tx.objectStore('blobs').put(blobs[name], name);
        tx.oncomplete = () => resolve();
        tx.onerror = tx.onabort = () => reject(tx.error || new Error('aborted'));
      });
    } finally {
      db.close();
    }
  }
  async function readProbeBlobs() {
    const db = await openDb(PROBE_DB, (created) => created.createObjectStore('blobs'));
    const out = {};
    try {
      const rows = await new Promise((resolve, reject) => {
        const tx = db.transaction('blobs');
        const keys = tx.objectStore('blobs').getAllKeys();
        const values = tx.objectStore('blobs').getAll();
        tx.oncomplete = () => resolve(keys.result.map((key, i) => [key, values.result[i]]));
        tx.onerror = () => reject(tx.error);
      });
      for (const row of rows) {
        try {
          out[row[0]] = row[1].size + ' ' + (await sha256(row[1]));
        } catch (error) {
          out[row[0]] = 'unreadable: ' + error;
        }
      }
    } finally {
      db.close();
    }
    return out;
  }
  function compareProbes(got, expected) {
    const outcome = {};
    for (const name in expected) {
      outcome[name] =
        got[name] === expected[name] ? 'intact' : 'WRONG: ' + (got[name] || 'missing');
    }
    return outcome;
  }

  /**
   * Store Blobs that REFER to bytes elsewhere — ranges of the picked file, the
   * picked file whole, ranges of a scratch file, scratch files whole — then
   * remove the scratch files at once. Whether each reads back intact now, and
   * after a load, is what decides which import lane this browser can take.
   */
  async function storeReferenceProbes(picked) {
    const expected = {};
    const blobs = {};
    const usageBefore = await navigator.storage.estimate().catch(() => ({}));

    const probe = manifest.probe;
    if (picked) {
      probe.ranges.forEach((range, i) => {
        blobs['picked-range-' + i] = new File(
          [picked.slice(range.from, range.to)],
          'page-' + i + '.png',
          { type: 'image/png' }
        );
        expected['picked-range-' + i] = range.to - range.from + ' ' + range.sha256;
      });
      blobs['picked-whole-wrapped'] = new File([picked], 'whole.png', { type: 'image/png' });
      blobs['picked-whole-as-is'] = picked;
      expected['picked-whole-wrapped'] = probe.size + ' ' + probe.sha256;
      expected['picked-whole-as-is'] = probe.size + ' ' + probe.sha256;
    }

    const scratch = await writeScratchFiles();
    if (typeof scratch === 'string') {
      await report('probe', 'scratch-files', null, { skipped: scratch });
    } else {
      for (let index = 0; index < scratch.length; index++) {
        const bytes = scratchBytes(SCRATCH_SIZES[index], index);
        const name = index === KEPT ? 'kept-scratch' : 'scratch-' + index;
        blobs[name + '-whole'] = new File([scratch[index]], 'page.png', {
          type: 'image/png'
        });
        expected[name + '-whole'] = bytes.length + ' ' + (await sha256(bytes.buffer));
        const cut = Math.floor(bytes.length / 3);
        blobs[name + '-range'] = new File([scratch[index].slice(cut)], 'page.png', {
          type: 'image/png'
        });
        expected[name + '-range'] =
          bytes.length - cut + ' ' + (await sha256(bytes.slice(cut).buffer));
      }
    }

    let stored = 'stored';
    try {
      await putProbeBlobs(blobs);
    } catch (error) {
      stored = 'refused: ' + error;
    }
    if (typeof scratch !== 'string') {
      // As the import does on engines it trusts: free the scratch space the moment the save completes.
      // One file stays until the next load: does the browser have its own copy by then?
      const root = await navigator.storage.getDirectory();
      for (let index = 0; index < scratch.length; index++) {
        if (index === KEPT) continue;
        await root.removeEntry('device-probe-' + index + '.scratch').catch(() => {});
      }
      state.keptScratch = 'present';
    }
    const usageAfter = await navigator.storage.estimate().catch(() => ({}));
    const now = compareProbes(await readProbeBlobs(), expected);
    state.probes = expected;
    save();
    await report(
      'probe',
      'references-same-session',
      stored === 'stored' && Object.keys(now).every((name) => now[name] === 'intact'),
      {
        stored,
        outcome: now,
        bytesStored: Object.keys(blobs).reduce((n, name) => n + blobs[name].size, 0),
        usageGrowth: (usageAfter.usage || 0) - (usageBefore.usage || 0)
      }
    );
  }

  async function verifyProbes(when) {
    if (!state.probes) return;
    const outcome = compareProbes(await readProbeBlobs(), state.probes);
    await report(
      'probe',
      'references-' + when,
      Object.keys(outcome).every((name) => outcome[name] === 'intact'),
      outcome
    );
    if (state.keptScratch !== 'present') return;
    // A load later, the kept scratch file goes too. Read once more now, and on every later load.
    const root = await navigator.storage.getDirectory();
    await root.removeEntry('device-probe-' + KEPT + '.scratch').catch(() => {});
    state.keptScratch = 'removed';
    save();
    const after = compareProbes(await readProbeBlobs(), state.probes);
    await report(
      'probe',
      'kept-scratch-removed-a-load-later',
      after['kept-scratch-whole'] === 'intact' && after['kept-scratch-range'] === 'intact',
      {
        'kept-scratch-whole': after['kept-scratch-whole'],
        'kept-scratch-range': after['kept-scratch-range']
      }
    );
  }

  // ---------------------------------------------------------------- imports

  async function importCase(testCase, files, source) {
    state.running = testCase.id;
    state.phase = 'importing';
    save();
    errors.length = 0;
    const tap = window.__importTap;
    const postedBefore = tap.posted.length;
    const expectedTitles = testCase.volumes.map((v) => v.volumeTitle);
    status('Importing ' + testCase.id + ' (' + Math.round(testCase.bytes / MiB) + ' MiB)…');
    let outcome;
    try {
      const before = await savedVolumeCount();
      if (!dialogButton('choose files')) {
        const nav = await until(uploadNavButton, 60000, 'the upload button');
        nav.click();
      }
      const choose = await until(() => dialogButton('choose files'), 15000, 'the upload dialog');
      queued = files;
      choose.click();
      const start = await until(() => dialogButton('Import'), 15000, 'the Import button');
      const from = performance.now();
      start.click();
      const deadline = Date.now() + testCase.timeoutMs;
      for (;;) {
        if ((await savedVolumeCount()) >= before + testCase.volumes.length) break;
        if (Date.now() > deadline) {
          throw new Error('not saved within ' + Math.round(testCase.timeoutMs / 1000) + ' s');
        }
        // Image-only volumes stop at a review step: approve it, as a person would.
        const approve = buttonsIn('[data-testid="image-only-review"] button').find(
          (b) => b.textContent.trim() === 'Import' && !b.disabled && visible(b)
        );
        if (approve) approve.click();
        await sleep(50);
      }
      const milliseconds = Math.round(performance.now() - from);
      await sleep(750);
      status('Checking ' + testCase.id + '…');
      const problems = differences(await HOST.readStoredVolumes(expectedTitles), testCase.volumes);
      outcome = {
        ok: problems.length === 0,
        milliseconds,
        MiBPerSecond: Math.round((testCase.bytes / MiB / milliseconds) * 10000) / 10,
        problems
      };
    } catch (error) {
      outcome = { ok: false, problems: [String((error && error.message) || error)] };
    }
    queued = null;
    outcome.workerModes = tap.posted
      .slice(postedBefore)
      .filter((m, i, all) => all.indexOf(m) === i);
    outcome.largestWorkerMessage = tap.largestMessageBytes;
    outcome.source = source || 'picked';
    if (errors.length) outcome.pageErrors = errors.slice(-6);
    state.running = null;
    state.done[testCase.id] = outcome.ok;
    if (outcome.ok && testCase.keep && state.kept.indexOf(testCase.id) < 0) {
      state.kept.push(testCase.id);
    }
    save();
    await report('import', testCase.id, outcome.ok, outcome);
    if (!testCase.keep) {
      await deleteVolumes(expectedTitles).catch((error) => log('could not delete: ' + error));
    }
    // The dialog closes itself when the import is done; do not start the next one inside it.
    await until(() => !document.querySelector('dialog[open]'), 20000, 'the dialog to close').catch(
      () => {}
    );
    return outcome.ok;
  }

  async function verifyKept(when) {
    if (!state.kept.length) return;
    status('Checking stored volumes (' + when + ')…');
    const cases = manifest.cases.filter((c) => state.kept.indexOf(c.id) >= 0);
    const titles = [];
    for (const c of cases) for (const v of c.volumes) titles.push(v.volumeTitle);
    let stored;
    try {
      stored = await HOST.readStoredVolumes(titles);
    } catch (error) {
      await report('stored', when, false, { problems: [String(error)] });
      return;
    }
    const failed = {};
    let intact = 0;
    for (const c of cases) {
      const problems = differences(stored, c.volumes);
      if (problems.length) failed[c.id] = problems;
      else intact++;
    }
    await report('stored', when, Object.keys(failed).length === 0, {
      intact,
      of: cases.length,
      failed
    });
    status('Idle. ' + summary());
  }

  function summary() {
    const ids = Object.keys(state.done);
    const failed = ids.filter((id) => !state.done[id]);
    return (
      ids.length +
      ' of ' +
      manifest.cases.length +
      ' cases run, ' +
      failed.length +
      ' failed' +
      (failed.length ? ': ' + failed.join(', ') : '')
    );
  }

  /** After a size failed, the larger ones of the same ladder only repeat it — and may take the tab down. */
  const ladderStopped = (testCase) =>
    !!testCase.ladder &&
    manifest.cases.some((c) => c.ladder === testCase.ladder && state.done[c.id] === false);

  async function probeInflateOnce() {
    if (state.inflateProbed) return;
    status('Probing the inflate stream…');
    await probeInflate();
    state.inflateProbed = true;
    save();
  }

  /** Straight away: a browser that copies stored Blobs lazily is caught mid-copy. */
  async function reloadAfterRun() {
    await report('phase', 'reloading', null, {});
    state.afterRun = true;
    save();
    location.reload();
  }

  async function run(files) {
    if (busy) return;
    busy = true;
    try {
      const byName = {};
      for (const file of files) byName[file.name] = file;
      const cases = manifest.cases.filter(
        (c) => !(c.id in state.done) && c.files.every((name) => name in byName)
      );
      await report('picked', 'files', null, {
        files: files.length,
        bytes: files.reduce((n, f) => n + f.size, 0),
        cases: cases.length
      });
      await probeInflateOnce();
      let kept = false;
      for (const testCase of cases) {
        if (ladderStopped(testCase)) {
          await report('import', testCase.id, null, { skipped: 'a smaller one failed' });
          continue;
        }
        const ok = await importCase(
          testCase,
          testCase.files.map((name) => byName[name])
        );
        if (ok && testCase.keep) kept = true;
      }
      const picked = byName[manifest.probe.name];
      let probed = false;
      if (!state.probes && (picked || cases.length)) {
        status('Storing the reference probes…');
        await storeReferenceProbes(picked || null);
        probed = true;
      }
      status('Run finished. ' + summary());
      if (kept || probed) await reloadAfterRun();
    } finally {
      busy = false;
    }
  }

  // ---------------------------------------------------------------- unattended

  async function sourceFolder(create) {
    const root = await navigator.storage.getDirectory();
    return root.getDirectoryHandle(SOURCE_DIR, { create });
  }
  async function removeSources(names) {
    try {
      const folder = await sourceFolder(false);
      for (const name of names) await folder.removeEntry(name).catch(() => {});
    } catch {
      // nothing was fetched
    }
  }

  /**
   * The files a person would have picked, without the person: fetched from the
   * host straight into origin-private files (a worker streams them to disk, so a
   * gigabyte never sits in memory) and handed back as the Files those give. Where
   * a browser has no origin-private files, the fetched Blob itself.
   */
  async function fetchSources(names, label) {
    const total = names.reduce((n, name) => n + (manifest.files[name] || 0), 0);
    const show = (bytes) =>
      status(
        'Fetching ' +
          label +
          ': ' +
          Math.round(bytes / MiB) +
          ' of ' +
          Math.round(total / MiB) +
          ' MiB…'
      );
    show(0);
    const source = `
      self.onmessage = async (event) => {
        const { origin, dir, names } = event.data;
        try {
          const root = await navigator.storage.getDirectory();
          const folder = await root.getDirectoryHandle(dir, { create: true });
          let all = 0, told = 0;
          for (const name of names) {
            const response = await fetch(origin + '/__device/file/' + encodeURIComponent(name), { cache: 'no-store' });
            if (!response.ok) throw new Error(name + ': HTTP ' + response.status);
            const handle = await folder.getFileHandle(name, { create: true });
            const access = await handle.createSyncAccessHandle();
            await access.truncate(0);
            const reader = response.body.getReader();
            let at = 0;
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              let written = 0;
              while (written < value.byteLength) {
                written += await access.write(value.subarray(written), { at: at + written });
              }
              at += value.byteLength;
              all += value.byteLength;
              if (all - told > 8 * 1048576) { told = all; self.postMessage({ bytes: all }); }
            }
            await access.flush();
            await access.close();
          }
          self.postMessage({ ok: true });
        } catch (error) {
          self.postMessage({ ok: false, error: String((error && error.message) || error) });
        }
      };`;
    let wrote = { ok: false, error: 'no origin-private files' };
    if (navigator.storage && navigator.storage.getDirectory) {
      const worker = new Worker(
        URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
      );
      wrote = await new Promise((resolve) => {
        worker.onmessage = (event) => {
          if ('ok' in event.data) resolve(event.data);
          else show(event.data.bytes);
        };
        worker.onerror = (event) => resolve({ ok: false, error: 'worker error: ' + event.message });
        worker.postMessage({ origin: location.origin, dir: SOURCE_DIR, names });
      });
      worker.terminate();
    }
    const files = [];
    let kind = 'fetched to an origin-private file';
    if (wrote.ok) {
      const folder = await sourceFolder(false);
      for (const name of names) files.push(await (await folder.getFileHandle(name)).getFile());
    } else {
      kind = 'fetched as a Blob (' + wrote.error + ')';
      let bytes = 0;
      for (const name of names) {
        const response = await fetch('/__device/file/' + encodeURIComponent(name), {
          cache: 'no-store'
        });
        if (!response.ok) throw new Error(name + ': HTTP ' + response.status);
        const blob = await response.blob();
        files.push(new File([blob], name));
        show((bytes += blob.size));
      }
    }
    for (const file of files) {
      if (file.size !== manifest.files[file.name]) {
        throw new Error(file.name + ': ' + file.size + ' bytes of ' + manifest.files[file.name]);
      }
    }
    return { files, kind };
  }

  /** Nothing is timed on a page that is not shown: a hidden one is throttled, behind a locked screen frozen. */
  async function whileHidden() {
    if (document.visibilityState !== 'hidden') return;
    status(
      'Waiting: this page is hidden (locked screen? another tab in front?). It goes on once shown.'
    );
    await report('page', 'waiting-while-hidden', null, {});
    await new Promise((resolve) => {
      const check = () => {
        if (document.visibilityState === 'hidden') return;
        document.removeEventListener('visibilitychange', check);
        resolve();
      };
      document.addEventListener('visibilitychange', check);
    });
  }

  async function autoRun() {
    if (busy || !state.auto) return;
    const wanted = (c) => state.auto === 'all' || (state.auto === 'sizes') === !!c.ladder;
    const pending = manifest.cases.filter(
      (c) => wanted(c) && !(c.id in state.done) && !state.skipped[c.id]
    );
    const probeDue = !state.probes && state.auto !== 'sizes';
    if (!pending.length && !probeDue) {
      if (!state.autoComplete) {
        state.autoComplete = true;
        save();
        const failed = Object.keys(state.done).filter((id) => !state.done[id]);
        await report('auto', 'complete', failed.length === 0, {
          run: Object.keys(state.done).length,
          failed,
          skipped: Object.keys(state.skipped)
        });
      }
      return;
    }
    busy = true;
    let reloading = false;
    try {
      await whileHidden();
      await report('auto', 'start', null, { mode: state.auto, cases: pending.length });
      await sourceFolder(false)
        .then(async () =>
          (await navigator.storage.getDirectory()).removeEntry(SOURCE_DIR, { recursive: true })
        )
        .catch(() => {});
      await probeInflateOnce();
      let kept = false;
      for (const testCase of pending) {
        if (ladderStopped(testCase)) {
          state.skipped[testCase.id] = true;
          save();
          await report('import', testCase.id, null, { skipped: 'a smaller one failed' });
          continue;
        }
        await whileHidden();
        // A tab that dies while fetching must not fetch the same case for ever.
        state.running = testCase.id;
        state.phase = 'fetching';
        save();
        let fetched;
        try {
          fetched = await fetchSources(testCase.files, testCase.id);
        } catch (error) {
          state.running = null;
          state.done[testCase.id] = false;
          save();
          await report('import', testCase.id, false, {
            problems: ['the files could not be fetched: ' + ((error && error.message) || error)]
          });
          await removeSources(testCase.files);
          continue;
        }
        const ok = await importCase(testCase, fetched.files, fetched.kind);
        // As a person who deletes the download once it is imported.
        await removeSources(testCase.files);
        if (ok && testCase.keep) kept = true;
      }
      let probed = false;
      if (probeDue) {
        status('Storing the reference probes…');
        const picked = await fetchSources([manifest.probe.name], 'the probe file').catch(
          (error) => {
            log('no probe file: ' + error);
            return null;
          }
        );
        await storeReferenceProbes(picked ? picked.files[0] : null);
        probed = true;
      }
      status('Run finished. ' + summary());
      if (kept || probed) {
        reloading = true;
        await reloadAfterRun();
      }
    } finally {
      busy = false;
    }
    // Nothing kept and nothing probed: no load follows, so say so now.
    if (!reloading) await autoRun();
  }

  // ---------------------------------------------------------------- start

  async function start() {
    if (document.readyState === 'loading') {
      await new Promise((resolve) => document.addEventListener('DOMContentLoaded', resolve));
    }
    buildPanel();
    manifest = await (await fetch('/__device/manifest.json', { cache: 'no-store' })).json();
    state = JSON.parse(localStorage.getItem(KEY) || 'null');
    if (!state || state.session !== manifest.session) {
      state = { session: manifest.session, loads: 0, done: {}, kept: [], running: null };
    }
    if (!state.device) {
      state.device = hex(crypto.getRandomValues(new Uint8Array(4)).buffer);
    }
    if (!state.skipped) state.skipped = {};
    if (AUTO) state.auto = AUTO[1];
    if (RUN) state.run = RUN[1];
    state.loads++;
    const crashed = state.running;
    const phase = state.phase || 'importing';
    state.running = null;
    const afterRun = state.afterRun;
    state.afterRun = false;
    save();
    fillControls();
    await probeEnvironment();
    if (crashed) {
      state.done[crashed] = false;
      save();
      await report('import', crashed, false, {
        problems: ['the page was reloaded while ' + phase + ' this case (tab killed?)']
      });
    }
    await until(uploadNavButton, 90000, 'the reader').catch((error) =>
      report('reader', 'start', false, { problems: [String(error)] })
    );
    const when = (afterRun ? 'after-reload' : 'after-reopen') + '-load-' + state.loads;
    await verifyProbes(when);
    await verifyKept(when);
    status('Idle. ' + summary());
    await autoRun();
    if (state.auto) status('Idle (unattended run over). ' + summary());
  }

  start().catch((error) => {
    log('FAIL runner: ' + error);
    void report('runner', 'start', false, { problems: [String(error)] });
  });
})();
