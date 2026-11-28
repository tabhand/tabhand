// A page watches for the clearest sign that an automation tool has attached to it: with the Runtime
// domain on, Chrome serialises every console argument, and building that preview runs a trap the
// page planted (the Error stack getter of older bots, the Proxy ownKeys trap that still fires on
// Chrome 138 and later). Tabhand must never turn that domain on, since it works in the user's own
// signed-in Chrome, so the probe stays cold through a snapshot, a click, typing, a key press and a
// print (whose PDF still comes back). The test also proves the probe works, by turning Runtime on in
// a tab of its own and watching it fire.
//
//   node test/undetected.mjs

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { browserDevTools, launchTestBrowser, sleep } from './harness.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** What each page has reported: `id` -> { reports, hit, native, globals }. */
const seen = {};
const seenFor = (id) => (seen[id] ??= { reports: 0, hit: false, native: false, globals: 0 });

const page = (title, id) => `<!doctype html><title>${title}</title>
<body style="font: 16px sans-serif; padding: 40px">
  <h1>${title}</h1>
  <p><input id="note" placeholder="Note"></p>
  <p><button id="click">Click me</button> <button id="print">Print</button></p>
  <p id="state">ready</p>
  <script>
    const id = ${JSON.stringify(id)};
    let hit = false;
    // The standard check for a DevTools protocol client: Chrome serialises a console argument only
    // while the Runtime domain is on, and building its preview walks the object's prototype chain,
    // which runs this Proxy's ownKeys trap. The Error stack getter is the older form of the same
    // check, kept for Chromium builds from before 138 (where it stopped firing).
    const probe = () => {
      const trap = new Proxy({}, { ownKeys() { hit = true; return []; } });
      console.debug(Object.create(trap));
      const error = new Error('probe');
      Object.defineProperty(error, 'stack', { get() { hit = true; return ''; } });
      console.debug(error);
    };
    setInterval(probe, 100);
    document.getElementById('click').addEventListener('click', () => {
      document.getElementById('state').textContent = 'clicked';
    });
    document.getElementById('print').addEventListener('click', () => window.print());
    setInterval(() => {
      let native = false;
      try { native = window.print.toString().includes('[native code]') && window.print.name === 'print'; } catch {}
      const globals = Object.getOwnPropertyNames(window).filter((name) => /tabhand/i.test(name)).length;
      fetch('/report?id=' + id + '&hit=' + (hit ? 1 : 0) + '&native=' + (native ? 1 : 0) + '&globals=' + globals).catch(() => {});
    }, 250);
  </script>
</body>`;

const server = http.createServer((request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  if (url.pathname === '/report') {
    const entry = seenFor(url.searchParams.get('id'));
    entry.reports++;
    entry.hit ||= url.searchParams.get('hit') === '1';
    entry.native = url.searchParams.get('native') === '1';
    entry.globals = Number(url.searchParams.get('globals') ?? 0);
    response.writeHead(204).end();
    return;
  }
  const control = url.pathname === '/control';
  response.writeHead(200, { 'content-type': 'text/html' });
  response.end(page(control ? 'Control page' : 'Undetected page', control ? 'control' : 'agent'));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await launchTestBrowser({ args: ['--remote-debugging-port=0'] });
const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${String(detail).slice(0, 240)})` : ''}`);
};

const client = new Client({ name: 'tabhand-undetected', version: '0' });
await client.connect(
  new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'bin/tabhand.mjs'), 'mcp', '--label', 'Claude'], env: { ...process.env } }),
);
const call = async (name, args = {}) => {
  const result = await client.callTool({ name, arguments: args });
  const text = result.content.filter((item) => item.type === 'text').map((item) => item.text).join('\n');
  return { ...result, text };
};
const tabIdOf = (text) => Number(/^Tab (\d+):/m.exec(text)?.[1]);

/** Lets the page report a few more times, then says whether its probe has fired. */
const probe = async (after) => {
  const before = seenFor('agent').reports;
  await sleep(800);
  const agent = seenFor('agent');
  check(`${after}, the page is still running and reporting`, agent.reports > before, `${agent.reports - before} reports`);
  check(`${after}, the detection probe stays cold`, !agent.hit, `hit: ${agent.hit}`);
};

try {
  if (!browser.connected) throw new Error('The test browser did not connect.');

  const opened = await call('browser_open_tab', { url: `${base}/agent` });
  const tabId = tabIdOf(opened.text);
  check('the detection page opens in an agent tab', Number.isInteger(tabId), opened.text);
  const snapshot = await call('browser_snapshot', { tabId });
  check('the page is read, with its field and buttons', !snapshot.isError && /Undetected page/.test(snapshot.text) && /button "Print"/.test(snapshot.text), snapshot.text.slice(0, 200));
  await probe('after a snapshot');
  check('the page sees no Tabhand global of its own', seenFor('agent').globals === 0, `${seenFor('agent').globals} globals named tabhand`);

  const clicked = await call('browser_click', { tabId, text: 'Click me' });
  const afterClick = await call('browser_snapshot', { tabId });
  check('the click reaches the page', !clicked.isError && /clicked/.test(afterClick.text), afterClick.text.slice(0, 160));
  await probe('after a click');

  const field = /textbox "Note" \[ref=(e\d+)\]/.exec(snapshot.text)?.[1];
  const typed = await call('browser_type', { tabId, ref: field, text: 'A note' });
  check('the text reaches the field', !typed.isError, typed.text.slice(0, 160));
  await probe('after typing');

  const pressed = await call('browser_press_key', { tabId, key: 'Tab' });
  check('the key press goes through', !pressed.isError, pressed.text.slice(0, 160));
  await probe('after a key press');

  // A print from the page: the PDF comes back, and print still looks native to the page.
  const reportsBeforePrint = seenFor('agent').reports;
  const printed = await call('browser_click', { tabId, text: 'Print' });
  const pdf = /The page asked to print, so Tabhand saved it as a PDF: (.+)$/m.exec(printed.text)?.[1]?.trim();
  check('the page prints without a print window taking the tab', Boolean(pdf) && !printed.isError, printed.text);
  check('the PDF is on disk and starts with %PDF', Boolean(pdf) && fs.existsSync(pdf) && fs.readFileSync(pdf).subarray(0, 5).toString() === '%PDF-', pdf);
  if (pdf) fs.rmSync(pdf, { force: true });
  await sleep(800);
  check('the page still reports after printing', seenFor('agent').reports > reportsBeforePrint, `${seenFor('agent').reports - reportsBeforePrint} reports`);
  check('print() still looks native to the page after the override', seenFor('agent').native, `native: ${seenFor('agent').native}`);
  check('the print leaves the detection probe cold', !seenFor('agent').hit, `hit: ${seenFor('agent').hit}`);
  await call('browser_close_tab', { tabId });

  // The probe itself works: turned on in a tab of its own, the Runtime domain makes it fire. Without
  // this, a probe broken by a Chrome update would pass the checks above by never firing at all.
  const devtools = await browserDevTools(browser.profile);
  try {
    const { targetId } = await devtools.send('Target.createTarget', { url: `${base}/control` });
    await sleep(1_000);
    check('the probe reports from a tab Tabhand is not on', seenFor('control').reports > 0, `${seenFor('control').reports} reports`);
    check('and that tab has not tripped it yet', !seenFor('control').hit, `hit: ${seenFor('control').hit}`);
    const { sessionId } = await devtools.send('Target.attachToTarget', { targetId, flatten: true });
    await devtools.send('Runtime.enable', {}, sessionId);
    await sleep(1_000);
    check('turning the Runtime domain on trips the probe, so the checks above mean something', seenFor('control').hit, `hit: ${seenFor('control').hit}`);
    await devtools.send('Target.closeTarget', { targetId });
  } finally {
    devtools.close();
  }
} catch (error) {
  check('test run', false, error.stack);
} finally {
  await client.close().catch(() => {});
  await browser.close();
  server.closeAllConnections?.();
  server.close();
}
console.log(results.every(Boolean) ? `${results.length}/${results.length} passed` : `${results.filter((ok) => !ok).length} of ${results.length} failed`);
process.exit(results.every(Boolean) ? 0 : 1);
