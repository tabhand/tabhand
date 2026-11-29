// TAB-68: a tab whose page stops answering, against local pages in a throwaway Chrome for Testing
// profile. A page that busy-loops makes the next call fail in seconds with a plain "stuck" message
// (detaching and re-attaching the debugger once first), later calls on that tab don't wait again,
// a page that comes back works again, and no call ever runs into the cap an agent waits for.
// A page that calls window.print() gets its PDF saved instead of Chrome's print window freezing the
// tab, and the result names the file.
//
//   node test/stuck-tabs.mjs

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { launchTestBrowser, sleep } from './harness.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** The most an agent may wait for a call here: the host's cap is 120 s. */
const CAP_MS = 120_000;
/** What a stuck tab may cost the call that finds it: the watchdog, a re-attach and one more try. */
const FIRST_STUCK_MS = 30_000;
/** What each later call on it may cost. */
const LATER_STUCK_MS = 6_000;

const server = http.createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'text/html' });
  const page = (title, body) => response.end(`<!doctype html><title>${title}</title>${body}`);
  if (request.url === '/stuck') {
    // Busy after the page loads, so the tab is the agent's before its script stops answering.
    page('Stuck page', `<h1>Stuck page</h1><script>addEventListener('load', () => setTimeout(() => { for (;;) {} }, 300));</script>`);
  } else if (request.url === '/freezes') {
    // Busy for ten seconds after a moment, then back: the tab has to answer again once it is done.
    page('Freezes page', `<h1>Freezes page</h1>
      <script>addEventListener('load', () => setTimeout(() => { const until = Date.now() + 10000; while (Date.now() < until); }, 1000));</script>`);
  } else if (request.url === '/print') {
    page('Quarterly report', `<h1>Quarterly report</h1><p>Numbers for the quarter.</p><button onclick="window.print()">Print</button><p id="cursor-at-print">not printed yet</p>`
      // What the printed copy shows of Tabhand's pointer, which is Tabhand's and not the page's.
      + `<script>addEventListener('beforeprint', () => { const c = document.querySelector('tabhand-cursor'); document.getElementById('cursor-at-print').textContent = 'cursor at print: ' + (c ? getComputedStyle(c).visibility : 'none'); });</script>`);
  } else page('Home', '<h1>Home</h1>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await launchTestBrowser();
const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${String(detail).slice(0, 240)})` : ''}`);
};

const client = new Client({ name: 'tabhand-stuck-tabs', version: '0' });
await client.connect(
  new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'bin/tabhand.mjs'), 'mcp', '--label', 'Claude'], env: { ...process.env } }),
);
/** One tool call, with how long the agent waited for it. */
const call = async (name, args = {}) => {
  const started = Date.now();
  const result = await client.callTool({ name, arguments: args });
  const text = result.content.filter((item) => item.type === 'text').map((item) => item.text).join('\n');
  return { ...result, text, ms: Date.now() - started };
};
const tabIdOf = (text) => Number(/^Tab (\d+):/m.exec(text)?.[1]);

const waits = [];
const record = (what, result) => {
  waits.push({ what, ms: result.ms });
  if (result.ms > CAP_MS) check(`no call passes the cap: ${what} took ${result.ms} ms`, false);
  return result;
};

try {
  if (!browser.connected) throw new Error('The test browser did not connect.');

  // A page that busy-loops: the call that finds it fails in the watchdog's time, not the cap.
  const opened = record('open a busy page', await call('browser_open_tab', { url: `${base}/stuck` }));
  const stuckTab = tabIdOf(opened.text);
  // The page starts busy a moment after it loads; the agent's next call finds it that way.
  await sleep(1_500);
  const first = record('the first call on a stuck tab', await call('browser_snapshot', { tabId: stuckTab }));
  check(
    'the first call on a busy page says the tab is stuck',
    first.isError && /This tab is stuck and isn't answering/.test(first.text) && /browser_close_tab/.test(first.text),
    `${first.ms} ms: ${first.text}`,
  );
  check(`and it fails within the watchdog's time (${FIRST_STUCK_MS / 1000} s)`, first.ms < FIRST_STUCK_MS, `${first.ms} ms`);
  const again = record('a later call on the stuck tab', await call('browser_snapshot', { tabId: stuckTab }));
  check('a later call on it says so again', again.isError && /This tab is stuck and isn't answering/.test(again.text), `${again.ms} ms: ${again.text}`);
  check(`and doesn't wait the watchdog again (${LATER_STUCK_MS / 1000} s)`, again.ms < LATER_STUCK_MS, `${again.ms} ms`);
  const closed = record('close the stuck tab', await call('browser_close_tab', { tabId: stuckTab }));
  check('the tab can still be closed', !closed.isError && /Closed tab/.test(closed.text), closed.text);

  // A page that freezes for a while, then answers again: the tab works once it is back.
  const freezing = record('open a page that freezes for 10 s', await call('browser_open_tab', { url: `${base}/freezes` }));
  const freezeTab = tabIdOf(freezing.text);
  // It goes busy a second after it loads; the call below finds it that way.
  await sleep(1_500);
  const during = record('a call while it freezes', await call('browser_snapshot', { tabId: freezeTab }));
  check('while the page is frozen the tab says it is stuck', during.isError && /This tab is stuck/.test(during.text), `${during.ms} ms: ${during.text}`);
  await sleep(10_000);
  const after = record('a call once it is back', await call('browser_snapshot', { tabId: freezeTab }));
  check('once the page answers again the tab works', !after.isError && /Freezes page/.test(after.text), `${after.ms} ms: ${after.text.slice(0, 120)}`);
  await call('browser_close_tab', { tabId: freezeTab });

  // A page that calls window.print(): a PDF on disk instead of Chrome's print window.
  const printing = record('open the print page', await call('browser_open_tab', { url: `${base}/print` }));
  const printTab = tabIdOf(printing.text);
  const printed = record('click Print', await call('browser_click', { tabId: printTab, text: 'Print' }));
  const pdf = /The page asked to print, so Tabhand saved it as a PDF: (.+)$/m.exec(printed.text)?.[1]?.trim();
  check('the agent is told the page printed and where the PDF went', Boolean(pdf) && !printed.isError, printed.text);
  check('the PDF is on disk and starts with %PDF', Boolean(pdf) && fs.existsSync(pdf) && fs.readFileSync(pdf).subarray(0, 5).toString() === '%PDF-', pdf);
  if (pdf) fs.rmSync(pdf, { force: true });
  const stillThere = record('read the page after printing', await call('browser_snapshot', { tabId: printTab }));
  check('the page still works after printing, so no print window took the tab', !stillThere.isError && /Quarterly report/.test(stillThere.text), stillThere.text.slice(0, 120));
  const seen = /cursor at print: (\w+)/.exec(stillThere.text)?.[1];
  check("the agent's pointer was on the page and hidden while it printed", seen === 'hidden', seen ?? stillThere.text.slice(0, 200));
  await call('browser_close_tab', { tabId: printTab });

  const slowest = waits.reduce((worst, one) => (one.ms > worst.ms ? one : worst), { what: 'none', ms: 0 });
  check(`no call passes the cap (slowest: ${slowest.what})`, slowest.ms < CAP_MS, `${slowest.ms} ms`);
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
