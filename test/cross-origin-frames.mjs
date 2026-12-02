// A page with a cross-origin iframe: the frame's content is a target of its own (an OOPIF), so it
// only shows in a snapshot and only takes clicks and typing through a child debugger session. This
// checks that the frame's content appears under its Iframe node with refs of its own, that refs and
// text find elements inside it, that the pointer lands on them in page coordinates, and that a ref
// from before the frame navigated is refused.
//
//   node test/cross-origin-frames.mjs

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { BridgeClient } from '../src/bridge-client.mjs';
import { browserDevTools, launchTestBrowser, sleep } from './harness.mjs';

const framePage = `<!doctype html><title>Payment frame</title>
<body style="font: 16px sans-serif; padding: 24px">
  <h1>Payment frame</h1>
  <p><button id="pay">Pay now</button> <button id="text">Text target</button></p>
  <p id="state">state: ready</p>
  <p id="hover">hover: no</p>
  <p><label>Card number <input id="card" aria-label="Card number"></label></p>
  <p><input id="file" type="file" aria-label="Attachment"><button id="pick">Choose attachment</button><input id="hidden" type="file" style="display: none"></p>
  <p id="files">files: none</p>
  <p id="picked">picked: none</p>
  <iframe id="nested" src="/nested" style="width: 420px; height: 120px; border: 2px solid #999"></iframe>
  <script>
    const pay = document.getElementById('pay');
    pay.addEventListener('mouseenter', () => { document.getElementById('hover').textContent = 'hover: yes'; });
    pay.addEventListener('click', () => { document.getElementById('state').textContent = 'state: clicked'; });
    document.getElementById('text').addEventListener('click', () => { document.getElementById('state').textContent = 'state: text clicked'; });
    const show = (input, line) => {
      document.getElementById(line).textContent = line + ': ' + ([...input.files].map((file) => file.name + ' (' + file.size + ' bytes)').join(', ') || 'none');
    };
    document.getElementById('file').addEventListener('change', () => show(document.getElementById('file'), 'files'));
    document.getElementById('hidden').addEventListener('change', () => show(document.getElementById('hidden'), 'picked'));
    document.getElementById('pick').addEventListener('click', () => {
      document.getElementById('picked').textContent = 'picked: clicked';
      document.getElementById('hidden').click();
    });
  </script>
</body>`;

const nestedPage = `<!doctype html><title>Nested frame</title>
<body style="font: 16px sans-serif"><h2>Nested frame heading</h2><button>Nested button</button></body>`;

const otherPage = `<!doctype html><title>Second frame</title>
<body style="font: 16px sans-serif; padding: 24px">
  <h1>Second frame</h1>
  <p><button id="second">Second button</button></p>
  <p id="state">state: second</p>
  <script>document.getElementById('second').addEventListener('click', () => { document.getElementById('state').textContent = 'state: second clicked'; });</script>
</body>`;

// A card field the way Stripe embeds one: a cross-origin frame marked role="presentation".
const cardPage = `<!doctype html><title>Card field</title>
<body style="font: 16px sans-serif"><input aria-label="Card holder" id="holder"></body>`;

const frameServer = http.createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'text/html' });
  if (request.url.startsWith('/card')) response.end(cardPage);
  else if (request.url.startsWith('/nested')) response.end(nestedPage);
  else if (request.url.startsWith('/other')) response.end(otherPage);
  else response.end(framePage);
});
// All interfaces, so the page can be reached as localhost while the top page is on 127.0.0.1:
// those are two sites, so Chrome gives the frame a process (and a debugger session) of its own.
await new Promise((resolve) => frameServer.listen(0, resolve));
const frameOrigin = `http://localhost:${frameServer.address().port}`;
const topServer = http.createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'text/html' });
  if (request.url.startsWith('/presentational')) {
    response.end(`<!doctype html><title>Shop</title><body><h1>Shop</h1>
      <iframe role="presentation" title="Secure card frame" src="${frameOrigin}/card" style="width: 400px; height: 80px"></iframe></body>`);
    return;
  }
  response.end(`<!doctype html><title>Checkout page</title>
  <body style="font: 16px sans-serif; padding: 20px">
    <h1>Checkout page</h1>
    <p><button id="change" onclick="document.getElementById('frame').src = '${frameOrigin}/other'; document.getElementById('changed').textContent = 'changed: yes';">Change frame</button></p>
    <p id="changed">changed: no</p>
    <iframe id="frame" src="${frameOrigin}/frame" style="width: 680px; height: 520px; border: 7px solid #333; padding: 9px"></iframe>
  </body>`);
});
await new Promise((resolve) => topServer.listen(0, '127.0.0.1', resolve));
const topUrl = `http://127.0.0.1:${topServer.address().port}/`;

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'tabhand-frames-'));
const note = path.join(folder, 'notes.txt');
fs.writeFileSync(note, 'hello from a frame\n');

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
const indentOf = (line) => line.length - line.trimStart().length;
const frameOf = (ref) => /^(f\d+)e\d+$/.exec(ref ?? '')?.[1] ?? null;
/** Waits for a page that a click or a script is loading. */
const untilText = async (tabId, text, timeoutMs = 6_000) => {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; ) {
    const snapshot = await lookAt(tabId);
    if (snapshot.includes(text)) return snapshot;
    await sleep(200);
  }
  return await lookAt(tabId);
};

try {
  if (!browser.connected) throw new Error('The test browser did not connect.');

  const opened = await bridge.request('open_tab', { url: topUrl });
  const { tabId } = opened;
  let snapshot = await lookAt(tabId);
  const payRef = refIn(snapshot, 'button "Pay now"');
  const cardRef = refIn(snapshot, 'textbox "Card number"');
  const fileRef = refIn(snapshot, 'Attachment');
  const frameRef = frameOf(payRef);
  const iframeLine = snapshot.split('\n').find((line) => /^\s*- Iframe\b/.test(line));
  const payLine = snapshot.split('\n').find((line) => /button "Pay now"/.test(line));
  check('the page and its cross-origin frame are both read', /Checkout page/.test(snapshot) && /Payment frame/.test(snapshot), snapshot.slice(0, 240));
  check(
    'the frame is a node of its own, with its content indented under it',
    Boolean(iframeLine && payLine && indentOf(payLine) > indentOf(iframeLine)),
    `${JSON.stringify(iframeLine)} / ${JSON.stringify(payLine)}`,
  );
  check('the frame gives refs of its own, and the page keeps e-refs', Boolean(frameRef && payRef && cardRef), `${payRef}, ${cardRef}`);
  check('the field and the button are in the same frame', frameOf(cardRef) === frameRef, `${payRef}, ${cardRef}`);
  check(
    'a nested same-origin iframe still reads as a frame node',
    /^  - Iframe$/m.test(snapshot) && /Payment frame/.test(snapshot),
    snapshot.split('\n').filter((line) => /Iframe/.test(line)).join(' / '),
  );

  const devtools = await browserDevTools(browser.profile);
  try {
    const { targetInfos } = await devtools.send('Target.getTargets');
    const frameTarget = targetInfos.find((info) => info.type === 'iframe' && info.url.startsWith(`${frameOrigin}/frame`));
    check('Chrome really runs the frame out of process', Boolean(frameTarget), frameTarget?.url ?? targetInfos.map((info) => `${info.type} ${info.url}`).join(', '));
  } finally {
    devtools.close();
  }

  const hovered = await attempt('hover', { tabId, ref: payRef });
  snapshot = hovered.ok ? await lookAt(tabId) : '';
  check('hovering by a frame ref puts the pointer on the button', hovered.ok && /hover: yes/.test(snapshot), hovered.ok ? /hover:[^\n]*/.exec(snapshot)?.[0] : hovered.error);

  const clicked = await attempt('click', { tabId, ref: payRef });
  snapshot = clicked.ok ? await lookAt(tabId) : '';
  check('clicking by a frame ref works', clicked.ok && /state: clicked/.test(snapshot), clicked.ok ? /state:[^\n]*/.exec(snapshot)?.[0] : clicked.error);

  const textClicked = await attempt('click', { tabId, text: 'Text target' });
  snapshot = textClicked.ok ? await lookAt(tabId) : '';
  check('clicking by text finds a button inside a frame', textClicked.ok && /state: text clicked/.test(snapshot), textClicked.ok ? /state:[^\n]*/.exec(snapshot)?.[0] : textClicked.error);

  const typed = await attempt('type', { tabId, ref: cardRef, text: '4242 4242' });
  snapshot = typed.ok ? await lookAt(tabId) : '';
  check('typing by a frame ref reaches the field', typed.ok && /textbox "Card number"[^\n]* value="4242 4242"/.test(snapshot), typed.ok ? /textbox "Card number"[^\n]*/.exec(snapshot)?.[0] : typed.error);

  const pressed = await attempt('press_key', { tabId, key: 'A' });
  snapshot = pressed.ok ? await lookAt(tabId) : '';
  check('a key press follows the focus into the frame', pressed.ok && /textbox "Card number"[^\n]* value="4242 4242A"/.test(snapshot), pressed.ok ? /textbox "Card number"[^\n]*/.exec(snapshot)?.[0] : pressed.error);

  const uploadId = crypto.randomUUID();
  const bytes = fs.readFileSync(note);
  for (let at = 0; at < bytes.length; at += 300 * 1024) {
    await bridge.request('upload_part', { uploadId, file: 0, data: bytes.subarray(at, at + 300 * 1024).toString('base64'), forTab: tabId });
  }
  const uploaded = await attempt('upload_files', { tabId, ref: fileRef, uploadId, files: [{ name: 'notes.txt', type: 'text/plain' }] });
  snapshot = uploaded.ok ? await lookAt(tabId) : '';
  check('a file field inside a frame takes a file', uploaded.ok && /files: notes\.txt \(19 bytes\)/.test(snapshot), uploaded.ok ? /files:[^\n]*/.exec(snapshot)?.[0] : uploaded.error);

  const picker = refIn(snapshot, 'button "Choose attachment"');
  const pickerUploadId = crypto.randomUUID();
  await bridge.request('upload_part', { uploadId: pickerUploadId, file: 0, data: bytes.toString('base64'), forTab: tabId });
  const picked = await attempt('upload_files', { tabId, ref: picker, uploadId: pickerUploadId, files: [{ name: 'notes.txt', type: 'text/plain' }] });
  snapshot = picked.ok ? await lookAt(tabId) : '';
  check("a button's file picker inside a frame is caught", picked.ok && /picked: notes\.txt \(19 bytes\)/.test(snapshot), picked.ok ? /picked:[^\n]*/.exec(snapshot)?.[0] : picked.error);

  const missing = await attempt('click', { tabId, text: 'Nothing shows this' });
  check('text that is nowhere says which frame was searched', !missing.ok && /Searched/.test(missing.error) && /localhost/.test(missing.error), missing.error);

  // The frame navigates to another document: a ref from before is refused, not acted on.
  snapshot = await lookAt(tabId);
  const oldRef = refIn(snapshot, 'button "Pay now"');
  const changeRef = refIn(snapshot, 'button "Change frame"');
  await bridge.request('click', { tabId, ref: changeRef });
  const second = await untilText(tabId, 'Second frame');
  const stale = oldRef ? await attempt('click', { tabId, ref: oldRef }) : { ok: true, error: '' };
  snapshot = await lookAt(tabId);
  check(
    'a frame ref from before the frame navigated is refused',
    Boolean(oldRef) && !stale.ok && /isn't from a snapshot of this page/.test(stale.error) && /state: second\b/.test(second) && /state: second\b/.test(snapshot),
    stale.ok ? 'the click went through' : stale.error,
  );
  const freshRef = refIn(snapshot, 'button "Second button"');
  const secondClick = freshRef ? await attempt('click', { tabId, ref: freshRef }) : { ok: false, error: 'no ref for the second frame' };
  snapshot = secondClick.ok ? await lookAt(tabId) : '';
  check('the frame that replaced it reads and works with fresh refs', secondClick.ok && /state: second clicked/.test(snapshot), secondClick.ok ? /state:[^\n]*/.exec(snapshot)?.[0] : secondClick.error);

  await bridge.request('close_tab', { tabId });

  // Stripe marks its card frames role="presentation", which Chrome calls IframePresentational.
  const shop = await bridge.request('open_tab', { url: `${topUrl}presentational` });
  const shopSnapshot = await untilText(shop.tabId, 'Card holder');
  const holderRef = refIn(shopSnapshot, 'textbox "Card holder"');
  check('a frame marked role="presentation" is read like any other frame', /IframePresentational/.test(shopSnapshot) && Boolean(frameOf(holderRef)), shopSnapshot);
  const holderTyped = holderRef ? await attempt('type', { tabId: shop.tabId, ref: holderRef, text: 'Ada Lovelace' }) : { ok: false, error: 'no ref for the card field' };
  const afterTyping = holderTyped.ok ? await lookAt(shop.tabId) : '';
  check('and its field takes typing by its frame ref', holderTyped.ok && /textbox "Card holder" value="Ada Lovelace"/.test(afterTyping), holderTyped.ok ? /textbox "Card holder"[^\n]*/.exec(afterTyping)?.[0] : holderTyped.error);
  await bridge.request('close_tab', { tabId: shop.tabId });
} catch (error) {
  check('test run', false, error.stack);
} finally {
  bridge.close();
  topServer.close();
  frameServer.close();
  await browser.close();
  fs.rmSync(folder, { recursive: true, force: true });
}

const failed = results.filter((ok) => !ok).length;
console.log(failed ? `${failed} check(s) failed` : 'All checks passed');
process.exit(failed ? 1 : 0);
