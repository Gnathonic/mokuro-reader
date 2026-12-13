/*
 * Open the device test in a browser that only WebDriver can reach, and keep the
 * session open until the unattended run is over:
 *
 *   node e2e/import/device/webdriver.mjs <webdriver url> <page url> [safari|ipad|iphone|simulator|chrome]
 *
 * Safari: `safaridriver -p 4444` on the Mac (from a terminal of the logged-in
 * desktop session, e.g. one made by Paseo; forward the port: `ssh -L
 * 4444:127.0.0.1:4444 <mac>`), with "Allow remote automation" ticked in Safari's
 * Developer settings — and, for an iPad or iPhone, the device on the Mac's cable,
 * trusted, with Settings > Apps > Safari > Advanced > Remote Automation on.
 *
 * The page drives itself (`?auto=all`): all this does is open it, accept the
 * host's self-signed certificate, and wait. Mind what it measures: a WebDriver
 * session is an isolated, private-window profile — what it stores is gone when
 * the session ends, and a browser may keep such storage in memory.
 */
const [driver, url, target = 'safari'] = process.argv.slice(2);
if (!driver || !url) {
  console.error(
    'usage: webdriver.mjs <webdriver url> <page url> [safari|ipad|iphone|simulator|chrome]'
  );
  process.exit(2);
}

const capabilities = {
  safari: { browserName: 'safari' },
  ipad: { browserName: 'safari', platformName: 'iOS', 'safari:deviceType': 'iPad' },
  iphone: { browserName: 'safari', platformName: 'iOS', 'safari:deviceType': 'iPhone' },
  simulator: {
    browserName: 'safari',
    platformName: 'iOS',
    'safari:deviceType': 'iPad',
    'safari:useSimulator': true
  },
  chrome: { browserName: 'chrome', 'goog:chromeOptions': { args: ['--headless=new'] } }
}[target];
if (!capabilities) throw new Error(`unknown target ${target}`);

async function call(method, path, body) {
  const response = await fetch(driver.replace(/\/$/, '') + path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const answer = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`${method} ${path}: ${answer.value?.message ?? response.status}`);
  }
  return answer.value;
}

const session = await call('POST', '/session', {
  capabilities: { alwaysMatch: { ...capabilities, acceptInsecureCerts: true } }
});
const at = `/session/${session.sessionId}`;
let closing = false;
const close = async () => {
  if (closing) return;
  closing = true;
  await call('DELETE', at).catch(() => {});
};
process.on('SIGINT', () => void close().then(() => process.exit(130)));

try {
  console.log(
    `[webdriver] ${session.capabilities?.browserName} ${session.capabilities?.browserVersion}`
  );
  await call('POST', `${at}/url`, { url });
  let last = '';
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 5000));
    // The runner's status line; asking for it is also what keeps the session alive.
    const status = await call('POST', `${at}/execute/sync`, {
      script:
        "const panel = [...document.querySelectorAll('body > div')].pop();" +
        'return panel && panel.firstChild ? panel.firstChild.textContent : "";',
      args: []
    }).catch((error) => `(${error.message})`);
    if (status !== last) console.log(`[webdriver] ${(last = status)}`);
    if (/^Idle \(unattended run over\)/.test(status)) break;
  }
} finally {
  await close();
}
