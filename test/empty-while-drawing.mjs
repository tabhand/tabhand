// TAB-72: a page that has loaded but whose app hasn't drawn yet, against local pages in a throwaway
// Chrome for Testing profile. An outline that comes back empty is read again for a few seconds, so
// an app that draws its first screen late is read once instead of looking blank; one that draws
// much later is told honestly that the page shows nothing yet, as is a page that really is empty.
//
//   node test/empty-while-drawing.mjs

import crypto from 'node:crypto';
import http from 'node:http';
import { BridgeClient } from '../src/bridge-client.mjs';
import { launchTestBrowser, sleep } from './harness.mjs';

const server = http.createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'text/html' });
  const page = (title, body) => response.end(`<!doctype html><title>${title}</title>${body}`);
  if (request.url === '/draws-3s') {
    page('Slow app', `<div id="app"></div>
      <script>setTimeout(() => { document.getElementById('app').innerHTML = '<h1>Dashboard</h1><button>Refresh</button>'; }, 3000);</script>`);
  } else if (request.url === '/draws-8s') {
    page('Slower app', `<div id="app"></div>
      <script>setTimeout(() => { document.getElementById('app').innerHTML = '<h1>Report</h1><button>Download</button>'; }, 8000);</script>`);
  } else if (request.url === '/empty') {
    page('Empty page', '');
  } else if (request.url === '/text') {
    page('Article', '<h1>An article</h1><p>Words, and nothing to press.</p>');
  } else page('Home', '<h1>Home</h1>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await launchTestBrowser();
const bridge = new BridgeClient({ sessionId: crypto.randomUUID(), label: 'Claude', theme: 'claude' });
const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${String(detail).slice(0, 240)})` : ''}`);
};
const timed = async (work) => {
  const started = Date.now();
  try {
    return { value: await work(), ms: Date.now() - started };
  } catch (error) {
    return { error, ms: Date.now() - started };
  }
};
const EMPTY_NOTE = /The page has loaded but shows nothing yet; its app may still be drawing\. Take another snapshot in a few seconds\./;

try {
  if (!browser.connected) throw new Error('The test browser did not connect.');

  // An app that draws its first screen three seconds after it loads: one snapshot has it.
  const slow = (await bridge.request('open_tab', { url: `${base}/draws-3s` })).tabId;
  const drawn = await timed(() => bridge.request('snapshot', { tabId: slow }));
  check('a page that draws after 3 s is read in one snapshot', !drawn.error && /button "Refresh" \[ref=e\d+\]/.test(drawn.value?.snapshot ?? ''), `${drawn.ms} ms: ${drawn.value?.snapshot}`);
  check('and the snapshot waited for it rather than saying the page is empty', drawn.ms >= 2_000 && drawn.ms < 10_000, `${drawn.ms} ms`);
  await bridge.request('close_tab', { tabId: slow });

  // An app that draws after eight seconds: the first snapshot says so, the next one has it.
  const slower = (await bridge.request('open_tab', { url: `${base}/draws-8s` })).tabId;
  const early = await timed(() => bridge.request('snapshot', { tabId: slower }));
  check(
    'a page that is still drawing says the page shows nothing yet',
    !early.error && EMPTY_NOTE.test(early.value?.snapshot ?? '') && !/still loading/.test(early.value?.snapshot ?? ''),
    `${early.ms} ms: ${early.value?.snapshot}`,
  );
  check('after waiting a few seconds for it, not longer than that', early.ms < 10_000, `${early.ms} ms`);
  const later = await timed(() => bridge.request('snapshot', { tabId: slower }));
  check('once the app draws, a later snapshot has its content', !later.error && /button "Download" \[ref=e\d+\]/.test(later.value?.snapshot ?? ''), `${later.ms} ms: ${later.value?.snapshot}`);
  await bridge.request('close_tab', { tabId: slower });

  // A page that really is empty: the honest answer, and not the "still loading" one.
  const empty = (await bridge.request('open_tab', { url: `${base}/empty` })).tabId;
  const nothing = await timed(() => bridge.request('snapshot', { tabId: empty }));
  check('a page that is really empty says it shows nothing', !nothing.error && EMPTY_NOTE.test(nothing.value?.snapshot ?? ''), `${nothing.ms} ms: ${nothing.value?.snapshot}`);
  check('and does not pretend it is still loading', !/still loading/.test(nothing.value?.snapshot ?? ''), nothing.value?.snapshot);
  await bridge.request('close_tab', { tabId: empty });

  // A page with words but nothing to press keeps what it shows: it isn't "showing nothing".
  const article = (await bridge.request('open_tab', { url: `${base}/text` })).tabId;
  const actions = await timed(() => bridge.request('snapshot', { tabId: article, interactiveOnly: true }));
  check(
    'a page with text but no controls keeps what it shows',
    !actions.error && /heading "An article"/.test(actions.value?.snapshot ?? '') && !EMPTY_NOTE.test(actions.value?.snapshot ?? ''),
    `${actions.ms} ms: ${actions.value?.snapshot}`,
  );
  await bridge.request('close_tab', { tabId: article });

  const waits = [drawn, early, later, nothing, actions].map((one) => one.ms);
  check('no snapshot passes the cap an agent waits for', Math.max(...waits) < 120_000, `${Math.max(...waits)} ms`);
} catch (error) {
  check('test run', false, error.stack);
} finally {
  bridge.close();
  await browser.close();
  server.closeAllConnections?.();
  server.close();
}
console.log(results.every(Boolean) ? `${results.length}/${results.length} passed` : `${results.filter((ok) => !ok).length} of ${results.length} failed`);
process.exit(results.every(Boolean) ? 0 : 1);
