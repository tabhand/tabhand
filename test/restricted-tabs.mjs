// TAB-15: pages Chrome keeps every extension off, in a throwaway Chrome for Testing profile. An
// agent that opens or navigates to one is refused before anything is tried, and a tab that ends up
// on one (Chrome drops the debugger the moment it lands there) says why on its next step instead of
// failing with "Detached while handling command." or "Cannot access a chrome:// URL", and is not
// attached again in a loop that only hides the reason. The page's address is read from the tab, so
// the Web Store check needs no network.
//
//   node test/restricted-tabs.mjs

import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BridgeClient } from '../src/bridge-client.mjs';
import { browserDevTools, launchTestBrowser, sleep } from './harness.mjs';

const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${String(detail).slice(0, 240)})` : ''}`);
};

// /slow never answers until the test lets it, which holds a navigation in flight.
let reachedSlow;
let answerSlow = () => {};
const slowArrived = new Promise((resolve) => (reachedSlow = resolve));
// /mid starts a page and never finishes it, so a load is under way when the test moves the tab.
const holds = [];
const server = http.createServer((request, response) => {
  if (request.url.startsWith('/mid')) {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.write('<!doctype html><title>Mid</title><h1>Started</h1>');
    holds.push(response);
    return;
  }
  if (request.url.startsWith('/slow')) {
    answerSlow = () => {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<!doctype html><title>Slow</title><h1>Hello after the wait</h1>');
    };
    reachedSlow();
    return;
  }
  response.writeHead(200, { 'content-type': 'text/html' });
  response.end('<!doctype html><title>Page</title><h1>Hello from the page</h1>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

// A stand-in for another extension (a password manager), whose pages an agent's tab can land on.
const autofill = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/autofill-extension');
const browser = await launchTestBrowser({ extensions: [autofill], args: ['--remote-debugging-port=0'] });
const bridge = new BridgeClient({ sessionId: crypto.randomUUID(), label: 'Claude', theme: 'claude' });
const step = async (cmd, params = {}) => {
  try {
    return { text: JSON.stringify(await bridge.request(cmd, params)) };
  } catch (error) {
    return { error: true, text: String(error?.message ?? error) };
  }
};
let devtools;
/** Runs an expression in the extension's service worker. */
async function inExtension(expression) {
  for (let i = 0; i < 50; i++) {
    const { targetInfos } = await devtools.send('Target.getTargets');
    const worker = targetInfos.find((target) => target.type === 'service_worker' && target.url.endsWith('/background.js'));
    if (worker) {
      const { sessionId } = await devtools.send('Target.attachToTarget', { targetId: worker.targetId, flatten: true });
      try {
        const { result, exceptionDetails } = await devtools.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
        if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
        return result.value;
      } finally {
        await devtools.send('Target.detachFromTarget', { sessionId }).catch(() => {});
      }
    }
    await sleep(100);
  }
  throw new Error('No extension service worker');
}
/** Sends the tab to a page of the browser's own, the way a link or the user would. */
const sendTabTo = (tabId, url) => inExtension(`chrome.tabs.update(${tabId}, { url: ${JSON.stringify(url)} }).then(() => true)`);
const attachCount = () => inExtension('globalThis.attaches ?? 0');
/** An unpacked extension's id comes from the path it is loaded from. */
const unpackedId = (folder) => [...crypto.createHash('sha256').update(folder).digest('hex').slice(0, 32)].map((digit) => String.fromCharCode(97 + parseInt(digit, 16))).join('');
const heldBy = async (count) => {
  for (let i = 0; i < 100 && holds.length < count; i++) await sleep(100);
  return holds.length >= count;
};
const BROWSER_PAGE = /Chrome doesn't let extensions control chrome:\/\/version\. Ask the user to do this step themselves\./;

try {
  if (!browser.connected) throw new Error('The test browser did not connect.');
  devtools = await browserDevTools(browser.profile);
  // Counts how often the extension asks Chrome to attach its debugger.
  await inExtension(`globalThis.attaches = 0; const attach = chrome.debugger.attach.bind(chrome.debugger); chrome.debugger.attach = (...args) => { globalThis.attaches++; return attach(...args); }; true`);

  const page = (await bridge.request('open_tab', { url: `${origin}/a` })).tabId;
  const tabsNow = async () => (await bridge.request('list_tabs')).tabs.map((tab) => tab.tabId);

  // a. Opening a page Chrome keeps extensions off is refused before a tab is made.
  let r = await step('open_tab', { url: 'chrome://settings' });
  check('open_tab on chrome://settings says why and asks the user', r.error && /control chrome:\/\/settings\. Ask the user to do this step themselves/.test(r.text), r.text);
  check('and leaves no tab behind', (await tabsNow()).length === 1);
  r = await step('open_tab', { url: 'https://chromewebstore.google.com/detail/tabhand/gcpbhianocgipfljeephofdmbpahkmei' });
  check('open_tab on the Chrome Web Store says why and asks the user', r.error && /control Chrome Web Store pages\. Ask the user to do this step themselves/.test(r.text), r.text);
  check('the Web Store check made no tab either', (await tabsNow()).length === 1);

  r = await step('open_tab', { url: 'http://chromewebstore.google.com/' });
  check('so does the Web Store over http, which it would send on to https', r.error && /control Chrome Web Store pages/.test(r.text), r.text);

  // b. So is navigating there, and the tab stays where it was.
  r = await step('navigate', { tabId: page, url: 'chrome://version' });
  check('navigate to chrome://version says why', r.error && BROWSER_PAGE.test(r.text), r.text);
  r = await step('snapshot', { tabId: page });
  check('the tab is still on its page and works', !r.error && /Hello from the page/.test(r.text), r.text);

  // c. A tab that lands on one: Chrome drops the debugger, and Tabhand doesn't try to attach again.
  // Chrome says where the tab is only after it has dropped the debugger, so the drop itself may be
  // answered by one attempt that fails; nothing after that may try again.
  const before = await attachCount();
  await sendTabTo(page, 'chrome://version');
  await sleep(2000);
  const afterDrop = await attachCount();
  check('a tab that lands on a browser page is attached again at most once', afterDrop - before <= 1, `${afterDrop - before} attaches`);
  r = await step('snapshot', { tabId: page });
  check('its next step names the page and asks the user', r.error && BROWSER_PAGE.test(r.text), r.text);
  r = await step('click', { tabId: page, text: 'anything' });
  check('so does any other step', r.error && BROWSER_PAGE.test(r.text), r.text);
  check('and no step tried to attach', (await attachCount()) === afterDrop, `${(await attachCount()) - afterDrop} attaches`);
  // Each further drop used to be answered by another attach, until five in half a minute.
  for (let i = 0; i < 3; i++) await step('simulate_detach', { tabId: page, reason: 'target_closed' });
  await sleep(1000);
  check('drops on that page are not answered by attaching again', (await attachCount()) === afterDrop, `${(await attachCount()) - afterDrop} attaches`);
  r = await step('close_tab', { tabId: page });
  check('the agent can still close that tab', !r.error && /closed/.test(r.text), r.text);

  // d. The first error is often not the real one: the step that takes the tab there fails with
  //    Chrome's "Detached while handling command.", and it says the real thing.
  const moving = (await bridge.request('open_tab', { url: `${origin}/b` })).tabId;
  const navigating = step('navigate', { tabId: moving, url: `${origin}/slow` });
  await slowArrived;
  await sendTabTo(moving, 'chrome://version');
  r = await navigating;
  answerSlow();
  check('a step cut short by landing on a browser page says so, not "Detached"', r.error && BROWSER_PAGE.test(r.text) && !/Detached/.test(r.text), r.text);
  await step('close_tab', { tabId: moving });

  // e. A page still loading when the tab moves: the step used to attach again every 200 ms until
  //    its 15 s were up and then report success.
  const loading = (await bridge.request('open_tab', { url: `${origin}/d` })).tabId;
  const attachesBeforeLoad = await attachCount();
  let started = Date.now();
  const midLoad = step('navigate', { tabId: loading, url: `${origin}/mid-navigate` });
  check('the page starts loading', await heldBy(1));
  await sleep(500);
  await sendTabTo(loading, 'chrome://version');
  r = await midLoad;
  check('a load that lands on a browser page says so', r.error && BROWSER_PAGE.test(r.text), r.text);
  check('and promptly, not when the wait runs out', Date.now() - started < 8000, `${Date.now() - started} ms`);
  check('and without attaching over and over', (await attachCount()) - attachesBeforeLoad <= 3, `${(await attachCount()) - attachesBeforeLoad} attaches`);
  await step('close_tab', { tabId: loading });

  // f. open_tab whose page lands on one: the tab it made is the one to explain.
  started = Date.now();
  const opening = step('open_tab', { url: `${origin}/mid-open` });
  check('the opened page starts loading', await heldBy(2));
  await sleep(500);
  const [opened] = await inExtension(`chrome.tabs.query({}).then((tabs) => tabs.filter((tab) => (tab.pendingUrl || tab.url || '').includes('/mid-open')).map((tab) => tab.id))`);
  await sendTabTo(opened, 'chrome://version');
  r = await opening;
  check('open_tab whose page lands on a browser page says so', r.error && BROWSER_PAGE.test(r.text), r.text);
  check('and promptly', Date.now() - started < 8000, `${Date.now() - started} ms`);
  await step('close_tab', { tabId: opened });
  for (const response of holds) response.end();

  // g. Another extension's page is not a frame to remove from the page.
  const foreign = (await bridge.request('open_tab', { url: `${origin}/e` })).tabId;
  await sendTabTo(foreign, `chrome-extension://${unpackedId(autofill)}/menu.html`);
  await sleep(1500);
  r = await step('snapshot', { tabId: foreign });
  check("a tab on another extension's page says so, and is not told to turn the extension off", r.error && /another extension's own page/.test(r.text) && !/shows its own frame/.test(r.text), r.text);
  await step('close_tab', { tabId: foreign });

  // h. Where the debugger is dropped for another extension's frame, it is still taken back.
  const ordinary = (await bridge.request('open_tab', { url: `${origin}/c` })).tabId;
  const attachesBefore = await attachCount();
  await bridge.request('simulate_detach', { tabId: ordinary, reason: 'target_closed' });
  await sleep(1000);
  check('an ordinary page whose debugger is dropped for target_closed is attached again', (await attachCount()) > attachesBefore, `${(await attachCount()) - attachesBefore} attaches`);
  r = await step('snapshot', { tabId: ordinary });
  check('and works', !r.error && /Hello from the page/.test(r.text), r.text);
} catch (error) {
  check('runs without throwing', false, error.stack);
} finally {
  devtools?.close();
  bridge.close();
  server.closeAllConnections?.();
  server.close();
  await browser.close();
}

const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
