/**
 * Memory of a browser's whole process tree, sampled from /proc (Linux).
 *
 * The number that matters is ANONYMOUS resident memory (`RssAnon`): what the
 * browser had to allocate. File-backed pages (the binary, mapped caches, the
 * archive being read) are the kernel's to drop, and counting them makes an
 * import that merely READS a large file look like one that holds it.
 *
 * The tree is found by the browser's own profile directory, never by process
 * name: other Playwright browsers run on a shared machine.
 */
import { readFileSync, readdirSync } from 'node:fs';

export interface MemorySample {
  /** Milliseconds since sampling started. */
  t: number;
  /** RssAnon of every process in the tree, bytes. */
  tree: number;
  /** The largest single process, bytes: the one a per-process limit would kill. */
  largest: number;
  /** Chromium only: renderer processes (page + its workers), bytes. */
  renderers: number;
}

export interface MemoryWindow {
  baseline: MemorySample;
  peak: { tree: number; largest: number; renderers: number };
  /** Peak minus the baseline, bytes. */
  growth: { tree: number; largest: number; renderers: number };
  samples: number;
}

interface Proc {
  pid: number;
  ppid: number;
  args: string;
}

function listProcesses(): Proc[] {
  const out: Proc[] = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
      // "pid (comm) state ppid ..." — comm may contain spaces and parentheses.
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      const args = readFileSync(`/proc/${name}/cmdline`, 'utf8').replaceAll('\0', ' ');
      out.push({ pid: Number(name), ppid, args });
    } catch {
      // exited between the listing and the read
    }
  }
  return out;
}

function rssAnon(pid: number): number {
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8');
    return Number(status.match(/RssAnon:\s+(\d+) kB/)?.[1] ?? 0) * 1024;
  } catch {
    return 0;
  }
}

export class TreeMemorySampler {
  readonly samples: MemorySample[] = [];
  private tree = new Map<number, boolean>(); // pid → is a Chromium renderer
  private timer: NodeJS.Timeout | null = null;
  private started = 0;
  private lastWalk = 0;

  /** `profileDir`: the browser's user data directory, as passed at launch. */
  constructor(
    private readonly profileDir: string,
    private readonly intervalMs = 100
  ) {}

  /** Re-discover the tree (processes come and go: renderers, workers, utility processes). */
  private walk(): void {
    const procs = listProcesses();
    const tree = new Map<number, boolean>();
    for (const p of procs) if (p.args.includes(this.profileDir)) tree.set(p.pid, false);
    for (let grew = true; grew;) {
      grew = false;
      for (const p of procs) {
        if (!tree.has(p.pid) && tree.has(p.ppid)) {
          tree.set(p.pid, false);
          grew = true;
        }
      }
    }
    for (const p of procs) if (tree.has(p.pid)) tree.set(p.pid, p.args.includes('--type=renderer'));
    this.tree = tree;
    this.lastWalk = Date.now();
  }

  private sample(): void {
    if (Date.now() - this.lastWalk > 500) this.walk();
    let tree = 0;
    let largest = 0;
    let renderers = 0;
    for (const [pid, renderer] of this.tree) {
      const anon = rssAnon(pid);
      tree += anon;
      if (anon > largest) largest = anon;
      if (renderer) renderers += anon;
    }
    this.samples.push({ t: Date.now() - this.started, tree, largest, renderers });
  }

  start(): void {
    this.started = Date.now();
    this.walk();
    if (this.tree.size === 0) {
      throw new Error(`no browser process found for profile ${this.profileDir}`);
    }
    this.sample();
    this.timer = setInterval(() => this.sample(), this.intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Marks "now": pass the returned index to `window()` when the measured work is done. */
  mark(): number {
    this.sample();
    return this.samples.length - 1;
  }

  window(from: number): MemoryWindow {
    this.sample();
    const baseline = this.samples[from];
    const slice = this.samples.slice(from);
    const peak = {
      tree: Math.max(...slice.map((s) => s.tree)),
      largest: Math.max(...slice.map((s) => s.largest)),
      renderers: Math.max(...slice.map((s) => s.renderers))
    };
    return {
      baseline,
      peak,
      growth: {
        tree: peak.tree - baseline.tree,
        largest: peak.largest - baseline.largest,
        renderers: peak.renderers - baseline.renderers
      },
      samples: slice.length
    };
  }
}

export const MiB = 2 ** 20;
export const toMiB = (bytes: number) => Math.round(bytes / MiB);
