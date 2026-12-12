// Replacing the text a field already holds (GitHub issue #9). Two ways an agent does it:
//
//   - browser_press_key Meta+A (or Control+A), then browser_type: the key press selects everything
//     the way a real Select All does, so the typing replaces the text instead of joining it.
//   - browser_type with clear: true, with a ref or (typing where the focus already is) without one,
//     in a text field, a textarea, a contenteditable and a field inside a cross-origin frame.
//
// The page's own keydown handler still gets the key first: one that cancels Meta+A keeps its say.
//
//   node test/replace-text.mjs

import crypto from 'node:crypto';
import http from 'node:http';
import { BridgeClient } from '../src/bridge-client.mjs';
import { launchTestBrowser, sleep } from './harness.mjs';

const OLD = 'OldName';
const NEW = 'NewName';

const field = (id, label) => `<p><label>${label} <input id="${id}" aria-label="${label}" value="${OLD}"></label></p>`;
const page = `<!doctype html><title>Replace text</title><body style="font: 16px sans-serif; padding: 24px">
  ${field('meta', 'Select all with Meta')}
  ${field('control', 'Select all with Control')}
  ${field('guarded', 'Guarded')}
  ${field('typed-clear', 'Clear without a ref')}
  ${field('typed-empty', 'Empty without a ref')}
  ${field('ref-clear', 'Clear with a ref')}
  <p><label>Notes <textarea id="textarea" aria-label="Notes">${OLD}</textarea></label></p>
  <p>Editor <span id="editable" role="textbox" aria-label="Editor" contenteditable>${OLD}</span></p>
  <p>Editor two <span id="editable-empty" role="textbox" aria-label="Editor two" contenteditable>${OLD}</span></p>
  <iframe id="frame" src="FRAME_ORIGIN/frame" style="width: 460px; height: 200px"></iframe>
  <script>
    const read = (element) => (element.isContentEditable ? element.textContent : element.value);
    // Each field reports what it holds whenever it changes, so the test reads the page's own state.
    document.addEventListener('input', (event) => {
      fetch('/value?id=' + event.target.id + '&value=' + encodeURIComponent(read(event.target)));
    });
    // The keys the page's handlers see, so the test can tell the page got the key press as pressed.
    const keys = [];
    document.addEventListener('keydown', (event) => {
      keys.push([event.key, event.metaKey ? 'meta' : event.ctrlKey ? 'control' : 'none'].join('~'));
      fetch('/keys?value=' + encodeURIComponent(keys.join('|')));
    });
    // A page that wants Meta+A for itself says so, and the browser then leaves the selection alone.
    document.getElementById('guarded').addEventListener('keydown', (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'a') event.preventDefault();
    });
  </script>
</body>`;

const framePage = `<!doctype html><title>Frame</title><body style="font: 16px sans-serif">
  <p><label>Frame meta <input id="frame-meta" aria-label="Frame meta" value="${OLD}"></label></p>
  <p><label>Frame clear <input id="frame-clear" aria-label="Frame clear" value="${OLD}"></label></p>
  <script>
    document.addEventListener('input', (event) => {
      fetch('/value?id=' + event.target.id + '&value=' + encodeURIComponent(event.target.value));
    });
  </script>
</body>`;

const values = {};
let keysSeen = '';
const server = http.createServer((request, response) => {
  const url = new URL(request.url, 'http://localhost');
  if (url.pathname === '/value') {
    values[url.searchParams.get('id')] = url.searchParams.get('value');
    response.end();
  } else if (url.pathname === '/keys') {
    // Reports can arrive out of order; the log only grows, so keep the longest.
    const value = url.searchParams.get('value') ?? '';
    if (value.length >= keysSeen.length) keysSeen = value;
    response.end();
  } else {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(url.pathname === '/frame' ? framePage : page.replace('FRAME_ORIGIN', frameOrigin));
  }
});
// All interfaces, so the frame can be reached as localhost while the top page is on 127.0.0.1:
// those are two sites, so Chrome gives the frame a process (and a debugger session) of its own.
await new Promise((resolve) => server.listen(0, resolve));
const frameOrigin = `http://localhost:${server.address().port}`;

const browser = await launchTestBrowser();
const bridge = new BridgeClient({ sessionId: crypto.randomUUID(), label: 'Claude', theme: 'claude' });
const results = [];
const check = (name, ok, detail) => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  (${detail})`);
};
const refOf = (snapshot, pattern) => pattern.exec(snapshot)?.[1];

/** What the page last reported for a field, once it has reported (a field that was never touched has nothing). */
const valueOf = async (id, expected) => {
  for (let i = 0; i < 40 && values[id] !== expected; i++) await sleep(50);
  await sleep(100);
  return values[id] ?? '(nothing reported)';
};

try {
  if (!browser.connected) throw new Error('The test browser did not connect.');
  const { tabId } = await bridge.request('open_tab', { url: `http://127.0.0.1:${server.address().port}/` });
  let snapshot;
  for (let i = 0; i < 40 && !/Frame meta/.test(snapshot ?? ''); i++) {
    ({ snapshot } = await bridge.request('snapshot', { tabId }));
    if (!/Frame meta/.test(snapshot)) await sleep(150);
  }
  const top = (label) => refOf(snapshot, new RegExp(`"${label}"[^\\n]*\\[ref=(e\\d+)\\]`));
  const framed = (label) => refOf(snapshot, new RegExp(`"${label}"[^\\n]*\\[ref=(f\\d+e\\d+)\\]`));

  // Select All by key, then typing with nothing cleared: the old text is replaced, not joined.
  for (const [id, label, combo] of [
    ['meta', 'Select all with Meta', 'Meta+A'],
    ['control', 'Select all with Control', 'Control+A'],
  ]) {
    await bridge.request('click', { tabId, ref: top(label) });
    await bridge.request('press_key', { tabId, key: combo });
    await bridge.request('type', { tabId, text: NEW });
    check(`${combo} then typing replaces the text`, (await valueOf(id, NEW)) === NEW, values[id] ?? '(nothing reported)');
  }
  const heard = keysSeen.split('|');
  check('the page still gets the Meta+A key press as pressed', heard.includes('A~meta'), keysSeen || '(no keys)');
  check('the page still gets the Control+A key press as pressed', heard.includes('A~control'), keysSeen || '(no keys)');

  // A page that cancels the shortcut keeps the browser from selecting: the typing lands after the text.
  await bridge.request('click', { tabId, ref: top('Guarded') });
  await bridge.request('press_key', { tabId, key: 'Meta+A' });
  await bridge.request('type', { tabId, text: NEW });
  check('a page that cancels Meta+A keeps the selection from changing', (await valueOf('guarded', `${OLD}${NEW}`)) === `${OLD}${NEW}`, values.guarded ?? '(nothing reported)');

  // clear without a ref: typing where the focus already is.
  await bridge.request('click', { tabId, ref: top('Clear without a ref') });
  await bridge.request('type', { tabId, text: NEW, clear: true });
  check('clear without a ref replaces the focused field', (await valueOf('typed-clear', NEW)) === NEW, values['typed-clear'] ?? '(nothing reported)');

  await bridge.request('click', { tabId, ref: top('Empty without a ref') });
  await bridge.request('type', { tabId, text: '', clear: true });
  check('clear with no text and no ref empties the focused field', (await valueOf('typed-empty', '')) === '', JSON.stringify(values['typed-empty'] ?? '(nothing reported)'));

  await bridge.request('click', { tabId, ref: top('Notes') });
  await bridge.request('type', { tabId, text: NEW, clear: true });
  check('clear without a ref replaces a textarea', (await valueOf('textarea', NEW)) === NEW, values.textarea ?? '(nothing reported)');

  await bridge.request('click', { tabId, ref: top('Editor') });
  await bridge.request('type', { tabId, text: NEW, clear: true });
  check('clear without a ref replaces a contenteditable', (await valueOf('editable', NEW)) === NEW, values.editable ?? '(nothing reported)');

  await bridge.request('click', { tabId, ref: top('Editor two') });
  await bridge.request('type', { tabId, text: '', clear: true });
  check('clear with no text and no ref empties a contenteditable', (await valueOf('editable-empty', '')) === '', JSON.stringify(values['editable-empty'] ?? '(nothing reported)'));

  // clear with a ref keeps working.
  await bridge.request('type', { tabId, ref: top('Clear with a ref'), text: NEW, clear: true });
  check('clear with a ref replaces the field', (await valueOf('ref-clear', NEW)) === NEW, values['ref-clear'] ?? '(nothing reported)');

  // Inside a cross-origin frame, the focus is in the frame's own process: both ways still reach it.
  await bridge.request('click', { tabId, ref: framed('Frame meta') });
  await bridge.request('press_key', { tabId, key: 'Meta+A' });
  await bridge.request('type', { tabId, text: NEW });
  check('Meta+A then typing replaces the text inside a cross-origin frame', (await valueOf('frame-meta', NEW)) === NEW, values['frame-meta'] ?? '(nothing reported)');

  await bridge.request('click', { tabId, ref: framed('Frame clear') });
  await bridge.request('type', { tabId, text: NEW, clear: true });
  check('clear without a ref replaces the focused field inside a cross-origin frame', (await valueOf('frame-clear', NEW)) === NEW, values['frame-clear'] ?? '(nothing reported)');

  // Nothing focused: there is no field to clear, and the agent is told so instead of typing nowhere.
  await bridge.request('click', { tabId, x: 700, y: 20 }).catch(() => {});
  const nothing = await bridge.request('type', { tabId, text: NEW, clear: true }).then(() => null, (error) => error.message);
  check('clear with nothing focused says so', typeof nothing === 'string' && /focus/i.test(nothing), nothing ?? '(no error)');
} catch (error) {
  check('test run', false, error.message);
} finally {
  bridge.close();
  server.close();
  await browser.close();
  console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
  process.exit(results.every(Boolean) ? 0 : 1);
}
