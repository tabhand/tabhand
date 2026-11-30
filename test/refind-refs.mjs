// A page that re-renders (React and the like) replaces the elements a snapshot gave refs to, so an
// action with an old ref finds a node that is no longer on the page (GitHub issue #6). This checks
// that Tabhand finds the element again by its accessibility role and name and says so, refuses to
// guess when several now match or none is left, and still refuses a ref from another page. A
// cross-origin frame keeps its own document and gets the same treatment inside its own session.
//
//   node test/refind-refs.mjs

import crypto from 'node:crypto';
import http from 'node:http';
import { BridgeClient } from '../src/bridge-client.mjs';
import { launchTestBrowser } from './harness.mjs';

// The list is rebuilt from nothing on every render, as a page's framework does: every button the
// agent has a ref for is a new element afterwards. The controls and the state line stay put.
const fixture = (title) => `<!doctype html><title>${title}</title>
<body style="font: 16px sans-serif; padding: 40px">
  <h1>${title}</h1>
  <p id="state">state: ready</p>
  <p>
    <button id="rerender">Re-render</button>
    <button id="two">Two saves</button>
    <button id="one">One save</button>
    <button id="none">Remove save</button>
  </p>
  <div id="app"></div>
  <script>
    let saves = 1;
    let rendered = 0;
    const say = (text) => { document.getElementById('state').textContent = 'state: ' + text; };
    function render() {
      rendered += 1;
      const app = document.getElementById('app');
      app.replaceChildren();
      const list = document.createElement('ul');
      for (const row of ['Alpha', 'Beta', 'Gamma']) {
        const item = document.createElement('li');
        const name = document.createElement('span');
        name.textContent = row;
        const del = document.createElement('button');
        del.setAttribute('aria-label', 'Delete ' + row);
        del.textContent = 'Delete';
        del.addEventListener('click', () => say('deleted ' + row));
        item.append(name, ' ', del);
        list.append(item);
      }
      app.append(list);
      for (let i = 0; i < saves; i++) {
        const save = document.createElement('button');
        save.setAttribute('aria-label', 'Save');
        save.textContent = 'Save';
        save.addEventListener('click', () => say('saved ' + rendered));
        app.append(save);
      }
      const label = document.createElement('label');
      label.textContent = 'Note ';
      const input = document.createElement('input');
      input.setAttribute('aria-label', 'Note');
      label.append(input);
      app.append(label);
    }
    document.getElementById('rerender').addEventListener('click', () => render());
    document.getElementById('two').addEventListener('click', () => { saves = 2; render(); });
    document.getElementById('one').addEventListener('click', () => { saves = 1; render(); });
    document.getElementById('none').addEventListener('click', () => { saves = 0; render(); });
    render();
  </script>
</body>`;

let port = 0;
const hostPage = () => `<!doctype html><title>Frame host</title>
<body style="font: 16px sans-serif; padding: 20px">
  <h1>Frame host</h1>
  <iframe src="http://localhost:${port}/frame" style="width: 780px; height: 560px; border: 2px solid #999"></iframe>
</body>`;

const server = http.createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'text/html' });
  if (request.url === '/frame-host') response.end(hostPage());
  else if (request.url === '/frame') response.end(fixture('Frame page'));
  else response.end(fixture('Refind page'));
});
// All interfaces, so the frame can be reached as localhost while the page is on 127.0.0.1:
// those are two sites, so Chrome gives the frame a process (and a debugger session) of its own.
await new Promise((resolve) => server.listen(0, resolve));
port = server.address().port;
const pageUrl = `http://127.0.0.1:${port}/page`;
const hostUrl = `http://127.0.0.1:${port}/frame-host`;

const browser = await launchTestBrowser({ args: ['--remote-debugging-port=0'] });
const bridge = new BridgeClient({ sessionId: crypto.randomUUID(), label: 'Claude', theme: 'claude' });
const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${String(detail).slice(0, 240)})` : ''}`);
};
const attempt = async (cmd, params) => {
  try {
    return { ok: true, result: await bridge.request(cmd, params) };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
};
const lookAt = async (tabId) => (await bridge.request('snapshot', { tabId })).snapshot;
const refIn = (snapshot, pattern) => new RegExp(`${pattern}[^\\n]*\\[ref=((?:f\\d+)?e\\d+)\\]`).exec(snapshot)?.[1];
const refsIn = (snapshot, pattern) => [...snapshot.matchAll(new RegExp(`${pattern}[^\\n]*\\[ref=((?:f\\d+)?e\\d+)\\]`, 'g'))].map((match) => match[1]);
const stateOf = (snapshot) => /state: (.+?)(?= - |$)/.exec(snapshot.replace(/\n\s*/g, ' '))?.[1] ?? '?';
const outcome = (step) => (step.ok ? 'went through' : step.error);

try {
  if (!browser.connected) throw new Error('The test browser did not connect.');

  // a. A whole list re-render replaces the Save button the snapshot gave a ref to.
  const { tabId } = await bridge.request('open_tab', { url: pageUrl });
  let snapshot = await lookAt(tabId);
  const saveRef = refIn(snapshot, 'button "Save"');
  const deleteRef = refIn(snapshot, 'button "Delete Alpha"');
  const fieldRef = refIn(snapshot, 'textbox "Note"');
  const rerenderRef = refIn(snapshot, 'button "Re-render"');
  const twoRef = refIn(snapshot, 'button "Two saves"');
  const oneRef = refIn(snapshot, 'button "One save"');
  const noneRef = refIn(snapshot, 'button "Remove save"');
  check(
    'the page gives refs for the list, the controls and the field',
    [saveRef, deleteRef, fieldRef, rerenderRef, twoRef, oneRef, noneRef].every(Boolean),
    `${saveRef}, ${deleteRef}, ${fieldRef}, ${rerenderRef}`,
  );

  const rerendered = await attempt('click', { tabId, ref: rerenderRef });
  snapshot = await lookAt(tabId);
  check(
    'a re-render replaces every element of the list',
    rerendered.ok && refIn(snapshot, 'button "Save"') !== saveRef && refIn(snapshot, 'button "Delete Alpha"') !== deleteRef,
    `${saveRef} → ${refIn(snapshot, 'button "Save"')}`,
  );

  // b. The old Save ref clicks the new Save, and the agent hears that it was found again.
  const saved = await attempt('click', { tabId, ref: saveRef });
  snapshot = await lookAt(tabId);
  check(
    'a re-rendered Save is found again and clicked',
    saved.ok && stateOf(snapshot) === 'saved 2',
    `${outcome(saved)}, ${stateOf(snapshot)}`,
  );
  check(
    'and the result says it was re-rendered and found again',
    saved.ok && saved.result.notes?.includes(`${saveRef} was re-rendered; Tabhand found button "Save" again.`),
    JSON.stringify(saved.result?.notes ?? []),
  );

  // c. So is a row's button, whose name says which row it belongs to.
  await attempt('click', { tabId, ref: rerenderRef });
  const deleted = await attempt('click', { tabId, ref: deleteRef });
  snapshot = await lookAt(tabId);
  check(
    'a row button with a name of its own is found again',
    deleted.ok && stateOf(snapshot) === 'deleted Alpha' && deleted.result.notes?.includes(`${deleteRef} was re-rendered; Tabhand found button "Delete Alpha" again.`),
    `${outcome(deleted)}, ${stateOf(snapshot)}, ${JSON.stringify(deleted.result?.notes ?? [])}`,
  );

  // d. A re-render that leaves two elements with the name refuses to guess which one the ref was.
  const two = await attempt('click', { tabId, ref: twoRef });
  snapshot = await lookAt(tabId);
  const beforeAmbiguous = stateOf(snapshot);
  const ambiguous = await attempt('click', { tabId, ref: saveRef });
  snapshot = await lookAt(tabId);
  check(
    'two elements with the same name refuse the click, naming the element',
    two.ok && refsIn(snapshot, 'button "Save"').length === 2 && !ambiguous.ok && /button "Save" \(e\d+\) is gone from the page\./.test(ambiguous.error),
    outcome(ambiguous),
  );
  check('and nothing was clicked while it was ambiguous', stateOf(snapshot) === beforeAmbiguous, `${beforeAmbiguous} → ${stateOf(snapshot)}`);

  // e. A re-render that really removes the element says which one is gone, and where to look.
  await attempt('click', { tabId, ref: oneRef });
  snapshot = await lookAt(tabId);
  const goneRef = refIn(snapshot, 'button "Save"');
  const removed = await attempt('click', { tabId, ref: noneRef });
  const gone = await attempt('click', { tabId, ref: goneRef });
  snapshot = await lookAt(tabId);
  check(
    'an element that is really gone is named, with the find that gets its new ref',
    removed.ok && !gone.ok && new RegExp(`button "Save" \\(${goneRef}\\) is gone from the page\\. Use browser_snapshot with find: "Save"`).test(gone.error),
    gone.ok ? 'the click went through' : gone.error,
  );
  check('and the removed Save was not clicked', !/saved \d/.test(stateOf(snapshot)), stateOf(snapshot));

  // f. A field is found again too, so typing keeps working after a re-render.
  snapshot = await lookAt(tabId);
  const noteRef = refIn(snapshot, 'textbox "Note"');
  await attempt('click', { tabId, ref: rerenderRef });
  const typed = await attempt('type', { tabId, ref: noteRef, text: 'kept' });
  snapshot = await lookAt(tabId);
  check(
    'typing into a re-rendered field reaches the new one',
    typed.ok && typed.result.notes?.includes(`${noteRef} was re-rendered; Tabhand found textbox "Note" again.`) && /textbox "Note"[^\n]* value="kept"/.test(snapshot),
    `${outcome(typed)}, ${/textbox "Note"[^\n]*/.exec(snapshot)?.[0] ?? 'no field'}, ${JSON.stringify(typed.result?.notes ?? [])}`,
  );

  // g. A ref from another page is still refused with the old message, and nothing there is touched.
  const other = await bridge.request('open_tab', { url: pageUrl });
  const across = await attempt('click', { tabId: other.tabId, ref: saveRef });
  const otherPage = await lookAt(other.tabId);
  check(
    "another page's ref is still refused",
    !across.ok && /isn't from a snapshot of this page/.test(across.error) && stateOf(otherPage) === 'ready',
    `${outcome(across)}, ${stateOf(otherPage)}`,
  );

  // h. A cross-origin frame has a document and a debugger session of its own: its elements are
  // found again there, and a page ref is still never used inside it.
  const framed = await bridge.request('open_tab', { url: hostUrl });
  snapshot = await lookAt(framed.tabId);
  const frameSave = refIn(snapshot, 'button "Save"');
  const frameRerender = refIn(snapshot, 'button "Re-render"');
  const frameDelete = refIn(snapshot, 'button "Delete Alpha"');
  check(
    'the frame gives refs of its own',
    Boolean(frameSave && frameRerender && frameDelete) && /^f\d+e\d+$/.test(frameSave) && frameDelete.startsWith(frameSave.slice(0, 2)),
    `${frameSave}, ${frameRerender}`,
  );
  const frameRendered = await attempt('click', { tabId: framed.tabId, ref: frameRerender });
  const frameAgain = await attempt('click', { tabId: framed.tabId, ref: frameSave });
  snapshot = await lookAt(framed.tabId);
  check(
    'a re-rendered element inside a cross-origin frame is found again and clicked',
    frameRendered.ok && frameAgain.ok && stateOf(snapshot) === 'saved 2',
    `${outcome(frameRendered)}, ${outcome(frameAgain)}, ${stateOf(snapshot)}`,
  );
  check(
    'and the note names the frame ref that was found again',
    frameAgain.ok && frameAgain.result.notes?.some((note) => note.startsWith(`${frameSave} was re-rendered; Tabhand found button "Save" again.`)),
    JSON.stringify(frameAgain.result?.notes ?? []),
  );

  for (const id of [tabId, other.tabId, framed.tabId]) await bridge.request('close_tab', { tabId: id });
} catch (error) {
  check('test run', false, error.stack);
} finally {
  bridge.close();
  server.close();
  await browser.close();
}

const failed = results.filter((ok) => !ok).length;
console.log(failed ? `${failed} check(s) failed` : 'All checks passed');
process.exit(failed ? 1 : 0);
