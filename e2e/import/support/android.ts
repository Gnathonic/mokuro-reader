/**
 * The import harness on an Android device or emulator: the same specs, against
 * the phone's own browser, reading files from the phone's own storage.
 *
 *   IMPORT_ANDROID_SERIAL=<adb serial>     which device (`adb devices`)
 *   IMPORT_ANDROID_BROWSER=chrome|samsung  default chrome
 *
 *   IMPORT_ANDROID_SERIAL=... IMPORT_E2E_SERVER=preview \
 *     npx playwright test -c playwright.import.config.ts integrity --project=chromium --workers=1
 *
 * One device has one browser: run with `--workers=1`.
 *
 * What is different from a desktop run, and why:
 *  - The browser is not launched; it is reached over the DevTools socket that
 *    Chromium-based Android browsers expose to adb. So there is no profile to
 *    throw away: a test starts by clearing the app origin's storage, and ends
 *    the same way.
 *  - Files are pushed to the device and picked BY DEVICE PATH, by answering the
 *    intercepted file chooser. (Playwright's own `setFiles` checks the path on
 *    the host.)
 *  - Playwright redirects downloads to a host directory that does not exist on
 *    the device; that is reset to the browser's default.
 *  - Memory comes from the device's `ps` (resident size per process; Android
 *    gives no anonymous/file split to the shell user).
 */
import { chromium, type BrowserContext, type CDPSession, type Page } from '@playwright/test';
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { statSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { promisify } from 'node:util';
import { ImportApp, type ImportPlatform, type MemoryProbe } from './app';
import type { MemorySample, MemoryWindow } from './memory';

const run = promisify(execFile);

const BROWSERS = {
  chrome: {
    package: 'com.android.chrome',
    activity: 'com.android.chrome/com.google.android.apps.chrome.Main',
    socket: 'chrome_devtools_remote',
    process: 'com.android.chrome'
  },
  samsung: {
    package: 'com.sec.android.app.sbrowser',
    activity: 'com.sec.android.app.sbrowser/.SBrowserMainActivity',
    socket: 'Terrace_devtools_remote',
    process: 'com.sec.android.app.sbrowser'
  }
} as const;

/** Where pushed fixtures live on the device. Nothing else is ever written or deleted. */
const DEVICE_ROOT = '/sdcard/Download/mokuro-import-test';

class DeviceMemory implements MemoryProbe {
  private readonly samples: MemorySample[] = [];
  private shell: ChildProcess | null = null;
  private started = 0;

  constructor(
    private readonly serial: string,
    private readonly processName: string
  ) {}

  start(): void {
    this.started = Date.now();
    // One long-lived shell: a fresh `adb shell` per sample costs more than the sample.
    this.shell = spawn('adb', [
      '-s',
      this.serial,
      'shell',
      `while true; do echo T; ps -A -o RSS,NAME | grep ${this.processName}; echo E; sleep 0.3; done`
    ]);
    let buffer = '';
    let current: MemorySample | null = null;
    this.shell.stdout!.on('data', (data: Buffer) => {
      buffer += data.toString();
      for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line === 'T')
          current = { t: Date.now() - this.started, tree: 0, largest: 0, renderers: 0 };
        else if (line === 'E') {
          if (current) this.samples.push(current);
          current = null;
        } else if (current) {
          const match = line.match(/^(\d+)\s+(\S+)/);
          if (!match) continue;
          const bytes = Number(match[1]) * 1024;
          current.tree += bytes;
          if (bytes > current.largest) current.largest = bytes;
          if (match[2].includes('sandboxed')) current.renderers += bytes;
        }
      }
    });
  }

  stop(): void {
    this.shell?.kill();
    this.shell = null;
  }

  mark(): number {
    return Math.max(0, this.samples.length - 1);
  }

  window(from: number): MemoryWindow {
    const slice = this.samples.slice(from);
    const baseline = slice[0] ?? { t: 0, tree: 0, largest: 0, renderers: 0 };
    const peak = {
      tree: Math.max(0, ...slice.map((s) => s.tree)),
      largest: Math.max(0, ...slice.map((s) => s.largest)),
      renderers: Math.max(0, ...slice.map((s) => s.renderers))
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

/** The host port a device's DevTools socket is forwarded to, one per device. */
function forwardPort(serial: string): number {
  let hash = 0;
  for (const ch of serial) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return 9400 + (hash % 500);
}

export async function launchAndroidImportApp(serial: string, baseURL: string): Promise<ImportApp> {
  const kind = (process.env.IMPORT_ANDROID_BROWSER ?? 'chrome') as keyof typeof BROWSERS;
  const browserInfo = BROWSERS[kind];
  if (!browserInfo)
    throw new Error(`IMPORT_ANDROID_BROWSER must be one of ${Object.keys(BROWSERS)}`);
  const adb = (...args: string[]) => run('adb', ['-s', serial, ...args], { maxBuffer: 2 ** 26 });
  const origin = new URL(baseURL).origin;
  const appPort = new URL(baseURL).port;
  const cdpPort = forwardPort(serial);

  // Awake and unlocked for the duration, then as it was.
  const stayOn = (
    await adb('shell', 'settings', 'get', 'global', 'stay_on_while_plugged_in')
  ).stdout.trim();
  await adb('shell', 'input', 'keyevent', 'KEYCODE_WAKEUP');
  await adb('shell', 'svc', 'power', 'stayon', 'usb');
  // Behind a lock screen the page is hidden: it gets no animation frames, and
  // every click waits for one until the test times out.
  await adb('shell', 'wm', 'dismiss-keyguard');
  await adb('shell', 'am', 'start', '-n', browserInfo.activity);
  for (let attempt = 0; ; attempt++) {
    const focus = (await adb('shell', 'dumpsys window | grep mCurrentFocus')).stdout;
    if (focus.includes(browserInfo.package)) break;
    if (attempt >= 10) {
      throw new Error(
        `${serial}: the browser is not in the foreground (${focus.trim() || 'no focus'}). Unlock the device.`
      );
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  // The device reaches the test server as its own localhost; we reach its DevTools as ours.
  await adb('reverse', `tcp:${appPort}`, `tcp:${appPort}`);
  await adb('forward', `tcp:${cdpPort}`, `localabstract:${browserInfo.socket}`);

  let browser;
  for (let attempt = 0; ; attempt++) {
    try {
      browser = await chromium.connectOverCDP(`http://localhost:${cdpPort}`);
      break;
    } catch (error) {
      if (attempt >= 20) throw new Error(`no DevTools on ${serial} (${kind}): ${String(error)}`);
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  const context: BrowserContext = browser.contexts()[0];
  const browserSession = await browser.newBrowserCDPSession();
  await browserSession.send('Browser.setDownloadBehavior', { behavior: 'default' });

  const page: Page = await context.newPage();
  await page.bringToFront();
  const session: CDPSession = await context.newCDPSession(page);
  await session.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' });

  const pushed = new Map<string, string>(); // host path → device path
  /** Push `path` (keeping its parent folder's name, which fixtures rely on) unless it is already there. */
  const push = async (path: string): Promise<string> => {
    const known = pushed.get(path);
    if (known) return known;
    const folder = `${DEVICE_ROOT}/${basename(dirname(path))}`;
    const target = `${folder}/${basename(path)}`;
    await adb('shell', 'mkdir', '-p', `'${folder}'`);
    const size = (
      await adb('shell', `stat -c %s '${target}' 2>/dev/null || echo -1`)
    ).stdout.trim();
    if (Number(size) !== statSync(path).size) await adb('push', path, target);
    pushed.set(path, target);
    return target;
  };

  /** Ports of this machine mapped onto the device for one test's servers. */
  const exposed: number[] = [];
  const platform: ImportPlatform = {
    kind: 'android',
    async chooseFiles(page, trigger, paths, directory) {
      if (directory) throw new Error('a phone cannot pick a folder');
      const devicePaths: string[] = [];
      for (const path of paths) devicePaths.push(await push(path));
      const chooserSession = await context.newCDPSession(page);
      await chooserSession.send('Page.enable');
      await chooserSession.send('DOM.enable');
      await chooserSession.send('Page.setInterceptFileChooserDialog', { enabled: true });
      const opened = new Promise<{ backendNodeId?: number }>((resolve) =>
        chooserSession.once('Page.fileChooserOpened', resolve)
      );
      await trigger();
      const chooser = await Promise.race([
        opened,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('the file chooser never opened')), 15_000)
        )
      ]);
      await chooserSession.send('DOM.setFileInputFiles', {
        files: devicePaths,
        backendNodeId: chooser.backendNodeId
      });
      await chooserSession.send('Page.setInterceptFileChooserDialog', { enabled: false });
      await chooserSession.detach().catch(() => {});
    },
    async deleteSources(paths) {
      for (const path of paths) {
        const target = pushed.get(path);
        if (!target) continue;
        await adb('shell', 'rm', '-f', `'${target}'`);
        pushed.delete(path);
      }
    },
    memory: () => new DeviceMemory(serial, browserInfo.process),
    async exposePort(port) {
      await adb('reverse', `tcp:${port}`, `tcp:${port}`);
      exposed.push(port);
    },
    async close() {
      try {
        const cleaner = await context.newCDPSession(app.page);
        await cleaner.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' });
      } catch {
        // the tab is gone (crashed): the next launch clears before it starts
      }
      await app.page.close().catch(() => {});
      await browser.close().catch(() => {});
      execFileSync('adb', [
        '-s',
        serial,
        'shell',
        'settings',
        'put',
        'global',
        'stay_on_while_plugged_in',
        stayOn || '0'
      ]);
      await adb('forward', '--remove', `tcp:${cdpPort}`).catch(() => {});
      // The servers behind these are gone; the app's own port stays for the next test.
      for (const port of exposed) {
        await adb('reverse', '--remove', `tcp:${port}`).catch(() => {});
      }
    }
  };
  const app = new ImportApp('chromium', context, page, platform, baseURL);
  await app.open();
  return app;
}

/** Remove every fixture this harness ever pushed to the device. */
export function wipeDeviceFixtures(serial: string): void {
  execFileSync('adb', ['-s', serial, 'shell', 'rm', '-rf', DEVICE_ROOT]);
}
