// browser_paste: text, HTML and files reach a page the way Cmd+V does. A page that handles paste
// itself gets the event, with the clipboard's data; one that doesn't gets the content inserted by
// the browser's own path, so a plain field still fills. The insert is the one a browser makes for a
// paste, not typing, so an editor that took the paste from the event without cancelling it (Docs
// does for plain text) can tell it apart and keep one copy. The clipboard has exactly the types the
// caller gave, as a real copy does, so an app that reads one it wasn't given reads nothing rather
// than the word "undefined". A page may take its typing in a same-origin frame (Google Docs) and
// may require Trusted Types with no default policy, which no part of the paste may depend on. A
// missing file and pressing "Paste" give the agent something to do instead.
//
//   node test/paste.mjs

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { build } from 'esbuild';
import { htmlText } from '../src/html-text.mjs';
import { launchTestBrowser, sleep } from './harness.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const picture = path.join(root, 'extension', 'icons', '128.png');

/** A page's script, bundled from the npm package the real site runs. */
const bundle = async (entry) =>
  (
    await build({
      entryPoints: [path.join(root, 'test', 'fixtures', 'paste', entry)],
      bundle: true,
      format: 'iife',
      write: false,
      define: { 'process.env.NODE_ENV': '"production"', global: 'globalThis' },
    })
  ).outputFiles[0].text;
const [draftScript, githubScript] = await Promise.all([bundle('draft.jsx'), bundle('github.js')]);

const page = `<!doctype html><title>Paste</title><body style="font: 16px sans-serif; padding: 40px">
  <p><label>Headline <input id="headline"></label></p>
  <p><label>Notes <textarea id="notes"></textarea></label></p>
  <p><div id="editor" contenteditable="true" role="textbox" aria-label="Editor" style="min-height: 60px; border: 1px solid #999; padding: 8px"></div></p>
  <div id="plain" contenteditable="true" role="textbox" aria-label="Plain editor" style="min-height: 60px; border: 1px solid #999; padding: 8px"></div>
  <p><div id="drop" tabindex="0" role="button" aria-label="Drop zone" style="min-height: 60px; border: 1px dashed #999; padding: 8px">Drop zone</div></p>
  <p><input id="locked" readonly value="kept" aria-label="Locked input"> <textarea id="frozen" readonly aria-label="Frozen notes">kept</textarea> <input id="off" disabled value="kept" aria-label="Disabled input"></p>
  <p id="received">Nothing pasted yet</p>
  <script>
    let seq = 0;
    const report = (where, data) => fetch(where, { method: 'POST', body: new URLSearchParams({ ...data, seq: ++seq }) }).catch(() => {});
    // What each field holds after a paste, and what the editor's HTML became.
    const fields = () => report('/fields', { headline: document.getElementById('headline').value, notes: document.getElementById('notes').value });
    document.getElementById('headline').addEventListener('input', fields);
    document.getElementById('notes').addEventListener('input', fields);
    const editor = document.getElementById('editor');
    new MutationObserver(() => report('/editor', { html: editor.innerHTML, text: editor.textContent })).observe(editor, { childList: true, subtree: true, characterData: true });
    // Locked fields: after a paste lands on one, what all of them hold and the insertion events seen.
    const lockedEvents = [];
    const reportLocked = () => report('/locked', {
      locked: document.getElementById('locked').value,
      frozen: document.getElementById('frozen').value,
      off: document.getElementById('off').value,
      events: lockedEvents.join(','),
    });
    for (const id of ['locked', 'frozen']) {
      const element = document.getElementById(id);
      for (const type of ['beforeinput', 'input']) element.addEventListener(type, () => lockedEvents.push(id + ':' + type));
      element.addEventListener('paste', () => setTimeout(reportLocked, 100));
    }
    // A plain editor that leaves the insert to Tabhand: it records the insertion events it sees, so
    // a paste can be told apart from typing.
    const plain = document.getElementById('plain');
    const plainEvents = [];
    const notePlain = (event) => {
      plainEvents.push(event.type + ':' + (event.inputType ?? ''));
      report('/plain', { text: plain.textContent, html: plain.innerHTML, events: plainEvents.join(',') });
    };
    plain.addEventListener('beforeinput', notePlain);
    plain.addEventListener('input', notePlain);
    // A div that handles paste itself, as a rich editor would: it takes the event, records what it
    // got in the page, and reports the same to the test.
    document.getElementById('drop').addEventListener('paste', (event) => {
      event.preventDefault();
      const data = event.clipboardData;
      const file = data.files[0];
      const fileLine = file ? file.name + ' ' + file.type + ' ' + file.size : 'none';
      const got = { types: [...data.types].join(','), text: data.getData('text/plain'), html: data.getData('text/html'), file: fileLine };
      document.getElementById('received').textContent =
        'types=' + got.types + ' text=' + got.text + ' html=' + got.html + ' file=' + got.file;
      report('/pasted', got);
    });
  </script>
</body>`;
// The pages that run a real library, as X's composer and GitHub's comment box do.
const draftPage = `<!doctype html><title>Composer</title><body style="font: 16px sans-serif; padding: 40px">
  <div id="composer"></div>
  <script src="/draft.js"></script>
</body>`;
const githubPage = `<!doctype html><title>Issue</title><body style="font: 16px sans-serif; padding: 40px">
  <textarea id="comment" aria-label="Add a comment" style="width: 400px; height: 80px"></textarea>
  <script src="/github.js"></script>
</body>`;
// Google Docs: the page takes typing in a hidden same-origin frame, and its CSP requires Trusted
// Types with no default policy, so a page that parses HTML for itself throws.
const docsCsp =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; object-src 'none'; base-uri 'none'; require-trusted-types-for 'script'";
const docsPage = (frame, pageTitle) => `<!doctype html><title>${pageTitle}</title><body style="margin: 0; font: 16px sans-serif">
  <p style="position: absolute; left: 20px; top: 20px; margin: 0"><textarea id="title" aria-label="Document title" style="width: 240px; height: 40px"></textarea></p>
  <div id="sheet" style="height: 100vh; padding: 100px 60px">The page takes typing in a hidden frame, as Google Docs does.</div>
  <iframe id="editor" title="Editor" src="${frame}" style="position: absolute; left: 480px; top: 240px; width: 520px; height: 320px; border: 1px solid #ccc"></iframe>
  <script>
    // As Docs does: a click on the page moves the typing into its frame; a click on the title field
    // keeps it.
    document.addEventListener('click', (event) => {
      if (event.target.id !== 'title') document.getElementById('editor').focus();
    });
    document.getElementById('title').addEventListener('input', (event) =>
      fetch('/report/docs-title', { method: 'POST', body: JSON.stringify({ value: event.target.value }) }).catch(() => {}));
  </script>
</body>`;
const docsFramePage = `<!doctype html><title>Editor</title><body contenteditable="true" style="margin: 0; padding: 20px; font: 16px sans-serif">Start here
  <script>
    const report = (data) => fetch('/report/docs-paste', { method: 'POST', body: JSON.stringify(data) }).catch(() => {});
    // The frame says when it is ready, so a test never clicks into a document that is still loading.
    document.addEventListener('DOMContentLoaded', () =>
      fetch('/report/docs-ready', { method: 'POST', body: JSON.stringify({ page: location.pathname }) }).catch(() => {}));
    // As Docs' hidden frame does: it takes the paste itself and reads the clipboard.
    document.body.addEventListener('paste', (event) => {
      event.preventDefault();
      const data = event.clipboardData;
      const file = data.files[0];
      const got = {
        types: [...data.types].join(','),
        text: data.getData('text/plain'),
        html: data.getData('text/html'),
        file: file ? file.name + ' ' + file.type + ' ' + file.size : 'none',
        inFrame: String(window !== window.top),
      };
      document.body.textContent = 'types=' + got.types + ' text=' + got.text + ' html=' + got.html + ' file=' + got.file;
      report(got);
    });
  </script>
</body>`;
const docsFrameQuietPage = `<!doctype html><title>Editor</title><head><script>
    // An editor that leaves the insert to Tabhand, as a page without a paste handler does.
    document.addEventListener('DOMContentLoaded', () =>
      fetch('/report/docs-ready', { method: 'POST', body: JSON.stringify({ page: location.pathname }) }).catch(() => {}));
    document.addEventListener('input', () =>
      fetch('/report/docs-quiet', { method: 'POST', body: JSON.stringify({ html: document.body.innerHTML, text: document.body.textContent }) }).catch(() => {}));
  </script></head><body contenteditable="true" style="margin: 0; min-height: 100vh; padding: 20px; font: 16px sans-serif">Start here</body>`;
const docsTypingFramePage = `<!doctype html><title>Editor</title><body style="margin: 0; padding: 20px; font: 16px sans-serif">
  <textarea id="box" aria-label="Typing box" style="position: absolute; left: 0; top: 0; width: 1px; height: 1px; border: 0; padding: 0; opacity: 0"></textarea>
  <p id="doc" style="margin-top: 40px">Start here</p>
  <script>
    // As Docs does, the page draws the document itself and keeps its typing in a hidden box full of
    // zero-width characters. The paste handler takes the clipboard's text without cancelling the
    // event; typing is a new insertion, but the browser's own insert for the paste the page already
    // took is not.
    const box = document.getElementById('box');
    box.value = '\\u200b\\u200b';
    const doc = document.getElementById('doc');
    const copies = [];
    const report = (data) => fetch('/report/docs-model', { method: 'POST', body: JSON.stringify(data) }).catch(() => {});
    const draw = () => (doc.textContent = copies.join(' '));
    document.addEventListener('DOMContentLoaded', () => {
      box.focus();
      fetch('/report/docs-ready', { method: 'POST', body: JSON.stringify({ page: location.pathname }) }).catch(() => {});
    });
    for (const type of ['mousedown', 'click']) document.addEventListener(type, () => box.focus());
    box.addEventListener('paste', (event) => {
      copies.push(event.clipboardData.getData('text/plain'));
      draw();
      report({ event: 'paste', copies, box: box.value });
    });
    box.addEventListener('input', (event) => {
      if (event.inputType === 'insertText') copies.push(box.value);
      box.value = '\\u200b\\u200b';
      draw();
      report({ event: 'input', inputType: event.inputType, copies, box: box.value });
    });
  </script>
</body>`;
const pages = {
  '/draft': draftPage,
  '/github': githubPage,
  '/docs': docsPage('/docs-frame', 'Document'),
  '/docs-quiet': docsPage('/docs-quiet-frame', 'Quiet document'),
  '/docs-typing': docsPage('/docs-typing-frame', 'Typing document'),
  '/docs-frame': docsFramePage,
  '/docs-quiet-frame': docsFrameQuietPage,
  '/docs-typing-frame': docsTypingFramePage,
};

/** What the pages last reported: each endpoint keeps the newest report, whichever request lands first. */
const state = { fields: {}, editor: {}, plain: {}, locked: {}, pasted: {}, seq: { fields: 0, editor: 0, plain: 0, locked: 0, pasted: 0 } };
/** What the real-library pages last reported about themselves. */
const reports = {};
const server = http.createServer((request, response) => {
  const url = new URL(request.url, 'http://localhost');
  if (request.method === 'POST') {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      if (url.pathname.startsWith('/report/')) {
        try {
          reports[url.pathname.slice('/report/'.length)] = JSON.parse(body);
        } catch {}
        response.end('ok');
        return;
      }
      const data = Object.fromEntries(new URLSearchParams(body));
      const where = url.pathname.slice(1);
      if (state[where] && Number(data.seq) >= state.seq[where]) {
        state.seq[where] = Number(data.seq);
        state[where] = data;
      }
      response.end('ok');
    });
    return;
  }
  if (url.pathname === '/draft.js' || url.pathname === '/github.js') {
    response.writeHead(200, { 'content-type': 'text/javascript' });
    response.end(url.pathname === '/draft.js' ? draftScript : githubScript);
    return;
  }
  const headers = { 'content-type': 'text/html' };
  // GitHub sends a strict CSP that also enforces Trusted Types, so the page that runs its paste
  // library is served under one.
  if (url.pathname === '/github') {
    headers['content-security-policy'] =
      "default-src 'self'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; require-trusted-types-for 'script'; trusted-types default";
  }
  // Google Docs requires Trusted Types and defines no default policy, so a page that parses HTML
  // for itself throws.
  if (url.pathname.startsWith('/docs')) headers['content-security-policy'] = docsCsp;
  response.writeHead(200, headers);
  response.end(pages[url.pathname] ?? page);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

const browser = await launchTestBrowser();
const client = new Client({ name: 'paste-test', version: '0' });
const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};
const call = async (name, args) => {
  const result = await client.callTool({ name, arguments: args });
  return { isError: Boolean(result.isError), text: result.content.map((item) => item.text ?? '').join('\n') };
};
/** Waits for a page report to say what the paste should leave there. */
const until = async (read, ok, tries = 50) => {
  let value = read();
  for (let i = 0; i < tries && !ok(value); i++) {
    await sleep(100);
    value = read();
  }
  return value;
};
/** A ref from a fresh snapshot, once the page has painted it. */
const refOn = async (tabId, pattern, tries = 20) => {
  for (let i = 0; i < tries; i++) {
    const snapshot = await call('browser_snapshot', { tabId });
    const found = new RegExp(`${pattern}[^\\n]*\\[ref=(e\\d+)\\]`).exec(snapshot.text)?.[1];
    if (found) return found;
    await sleep(150);
  }
  return undefined;
};

try {
  if (!browser.connected) throw new Error('The test browser did not connect.');
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'bin', 'tabhand.mjs'), 'mcp'], env: process.env }));

  const { tools } = await client.listTools();
  const pasteTool = tools.find((tool) => tool.name === 'browser_paste');
  const instructions = client.getInstructions() ?? '';
  check('browser_paste is in the tool list, and the instructions still fit', Boolean(pasteTool) && instructions.length < 2048, `${tools.length} tools, ${instructions.length} chars`);

  // The text a browser pastes into a plain field from HTML: a line per block, and a blank line where
  // the HTML leaves one (a <br> on its own, two in a row, or an empty paragraph).
  for (const [html, expected] of [
    ['<p>Hello</p><p>world</p>', 'Hello\nworld'],
    ['<p>Hello</p><p><br></p><p>world</p>', 'Hello\n\nworld'],
    ['<p>a<br><br>b</p>', 'a\n\nb'],
    ['<p>one</p><p></p><p>two</p>', 'one\n\ntwo'],
    ['<p>a<br></p>', 'a'],
    ['<p></p><p>x</p><p><br></p>', 'x'],
  ]) {
    check(`HTML ${JSON.stringify(html)} pastes as ${JSON.stringify(expected)}`, htmlText(html) === expected, JSON.stringify(htmlText(html)));
  }

  const opened = await call('browser_open_tab', { url: origin });
  const tabId = Number(/^Tab (\d+):/.exec(opened.text)?.[1]);
  const snapshot = await call('browser_snapshot', { tabId });
  const ref = (pattern) => new RegExp(`${pattern}[^\\n]*\\[ref=(e\\d+)\\]`).exec(snapshot.text)?.[1];
  const headline = ref('textbox "Headline"');
  const notes = ref('textbox "Notes"');
  const editor = ref('textbox "Editor"');
  const plainEditor = ref('textbox "Plain editor"');
  const drop = ref('"Drop zone"');
  const lockedInput = ref('textbox "Locked input"');
  const frozen = ref('textbox "Frozen notes"');
  const disabledInput = ref('textbox "Disabled input"');
  check('each paste target has a ref', Boolean(headline && notes && editor && plainEditor && drop), `${headline}, ${notes}, ${editor}, ${plainEditor}, ${drop}`);

  const unfocused = await call('browser_paste', { tabId, text: 'nowhere' });
  check(
    'pasting with nothing focused says where to paste',
    unfocused.isError && /Nothing has the focus/.test(unfocused.text),
    unfocused.text,
  );

  const typed = await call('browser_paste', { tabId, ref: headline, text: 'Pasted by Tabhand' });
  const typedField = await until(() => state.fields.headline, (value) => value === 'Pasted by Tabhand');
  check('text lands in a plain input', !typed.isError && typedField === 'Pasted by Tabhand', typedField ?? '(nothing)');
  check(
    'and the result says Tabhand inserted it, and what the field holds',
    /Tabhand inserted the text/.test(typed.text) && typed.text.includes('The field now reads "Pasted by Tabhand".'),
    typed.text,
  );

  const noted = await call('browser_paste', { tabId, ref: notes, text: 'Two lines' });
  const notedField = await until(() => state.fields.notes, (value) => value === 'Two lines');
  check('text lands in a plain textarea', !noted.isError && notedField === 'Two lines', notedField ?? '(nothing)');

  const rich = await call('browser_paste', { tabId, ref: editor, html: '<p>Good <strong>morning</strong></p>' });
  const shown = await until(() => state.editor, (value) => value.html?.includes('<strong>morning</strong>'));
  check(
    'HTML lands formatted in a contenteditable',
    !rich.isError && shown.html?.includes('<strong>morning</strong>') && shown.text === 'Good morning',
    `${shown.html ?? '(nothing)'} text: ${JSON.stringify(shown.text ?? '')}`,
  );
  check('and the result says it inserted the HTML', /Tabhand inserted the HTML/.test(rich.text), rich.text);

  // A plain editor with no paste handler: the text still lands once, and the page sees the insert a
  // browser makes for a paste rather than the one it makes for typing, since an editor that already
  // took the paste from the event must be able to skip it.
  const plainText = await call('browser_paste', { tabId, ref: plainEditor, text: 'Pasted once' });
  const plainSeen = await until(() => state.plain, (value) => value?.text?.includes('Pasted once'));
  check('text lands exactly once in a plain contenteditable', !plainText.isError && plainSeen?.text === 'Pasted once', plainSeen?.text ?? '(nothing)');
  check(
    "and the page sees the browser's paste insertion, not typing",
    plainSeen?.events === 'beforeinput:insertFromPaste,input:insertFromPaste',
    plainSeen?.events ?? '(no events)',
  );
  check(
    'and the result says Tabhand inserted the text, and what the editor holds',
    /Tabhand inserted the text/.test(plainText.text) && plainText.text.includes('The field now reads "Pasted once".'),
    plainText.text,
  );

  // A locked field takes no paste, as in Chrome: the page gets the event, and nothing changes.
  const offPaste = await call('browser_paste', { tabId, ref: disabledInput, text: 'into the disabled one' });
  check('a disabled input takes no paste, and the agent is told', offPaste.isError, offPaste.text);
  const lockedPaste = await call('browser_paste', { tabId, ref: lockedInput, text: 'into the readonly input' });
  const frozenPaste = await call('browser_paste', { tabId, ref: frozen, text: 'into the readonly textarea' });
  const lockedSeen = await until(() => state.locked, (value) => value?.frozen !== undefined, 20);
  check(
    'readonly and disabled fields keep their value, and see no insertion',
    !lockedPaste.isError && !frozenPaste.isError && lockedSeen?.locked === 'kept' && lockedSeen.frozen === 'kept' && lockedSeen.off === 'kept' && lockedSeen.events === '',
    JSON.stringify(lockedSeen ?? null),
  );
  check(
    'and the result says nothing was inserted, and not what the field now reads',
    [lockedPaste, frozenPaste].every((result) => /so nothing was inserted/.test(result.text) && !/The field now reads/.test(result.text)),
    `${lockedPaste.text} | ${frozenPaste.text}`,
  );

  const pictureBytes = fs.readFileSync(picture);
  // An image alone into a contenteditable that doesn't handle it, as with ProseMirror: Chrome puts the
  // picture in as an <img>, so Tabhand does, with the insertion events of a paste.
  const imagePaste = await call('browser_paste', { tabId, ref: plainEditor, file: picture });
  const imageSeen = await until(() => state.plain, (value) => value?.html?.includes('<img'));
  const imageSource = `data:image/png;base64,${pictureBytes.toString('base64')}`;
  check(
    'an image alone lands as an <img> holding its data in a plain contenteditable',
    !imagePaste.isError && imageSeen?.html?.includes(`<img src="${imageSource}">`) && imageSeen.html.includes('Pasted once'),
    imageSeen?.html?.slice(0, 120) ?? '(nothing)',
  );
  check(
    "and the page sees the browser's paste insertion, and the result says Tabhand inserted the image",
    imageSeen?.events?.endsWith('beforeinput:insertFromPaste,input:insertFromPaste') && /Tabhand inserted the image/.test(imagePaste.text),
    `${imageSeen?.events ?? '(no events)'} | ${imagePaste.text}`,
  );

  const handled = await call('browser_paste', { tabId, ref: drop, text: 'hello', html: '<b>hello</b>', file: picture });
  const received = await until(() => state.pasted, (value) => value.file && value.file !== 'none' && value.text === 'hello');
  const types = String(received.types ?? '').split(',');
  check(
    "a page's own paste handler gets text, HTML and an image",
    !handled.isError &&
      ['text/plain', 'text/html', 'Files'].every((type) => types.includes(type)) &&
      received.text === 'hello' &&
      received.html === '<b>hello</b>' &&
      received.file === `${path.basename(picture)} image/png ${pictureBytes.length}`,
    JSON.stringify(received),
  );
  check('and the result says the page handled the paste itself', /The page handled the paste itself/.test(handled.text), handled.text);
  const handlerPage = await call('browser_snapshot', { tabId });
  const recorded = `types=${received.types} text=hello html=<b>hello</b> file=${path.basename(picture)} image/png ${pictureBytes.length}`;
  check('and the page recorded what it received in its own DOM', handlerPage.text.includes(recorded), recorded);

  const missing = path.join(path.dirname(picture), `missing-${crypto.randomUUID()}.png`);
  const noFile = await call('browser_paste', { tabId, ref: drop, file: missing });
  check('a missing file fails with the path it looked at', noFile.isError && noFile.text.includes(`No file at ${missing}.`), noFile.text);

  // A copy carries only what was copied: an app that asks for the type it wasn't given reads
  // nothing, not the word "undefined".
  const dropText = await call('browser_paste', { tabId, ref: drop, text: 'only text' });
  const onlyText = await until(() => state.pasted, (value) => value.text === 'only text');
  check(
    'text alone arrives as text/plain only, as a real copy does',
    !dropText.isError && onlyText.types === 'text/plain' && onlyText.html === '',
    JSON.stringify(onlyText),
  );

  // X's post box is a Draft.js editor, which inserts whatever HTML the clipboard carries.
  const draftTab = Number(/^Tab (\d+):/.exec((await call('browser_open_tab', { url: `${origin}/draft` })).text)?.[1]);
  const composer = await refOn(draftTab, 'textbox "Post text"');
  check('the Draft.js composer has a ref', Boolean(composer), composer);
  const wrote = await call('browser_paste', { tabId: draftTab, ref: composer, text: 'tabhand paste test, plain text.' });
  const draftEvent = await until(() => reports['draft-event'], (value) => value?.text === 'tabhand paste test, plain text.');
  check(
    'a Draft.js composer is given the text and no HTML of its own accord',
    draftEvent?.types === 'text/plain' && draftEvent.html === '',
    JSON.stringify(draftEvent ?? null),
  );
  const composed = await until(() => reports.draft, (value) => value?.text !== undefined);
  check(
    'and the composer holds that text, not the word undefined',
    composed?.text === 'tabhand paste test, plain text.',
    JSON.stringify(composed ?? null),
  );
  check(
    'and the result says the page handled the paste and what it holds',
    /The page handled the paste itself/.test(wrote.text) && wrote.text.includes('The field now reads "tabhand paste test, plain text.".'),
    wrote.text,
  );

  // A composer of its own for the HTML, so its text starts empty.
  const richTab = Number(/^Tab (\d+):/.exec((await call('browser_open_tab', { url: `${origin}/draft` })).text)?.[1]);
  const richComposer = await refOn(richTab, 'textbox "Post text"');
  delete reports.draft;
  const draftHtml = await call('browser_paste', { tabId: richTab, ref: richComposer, html: '<b>bold part</b> and <i>italic part</i>' });
  const drafted = await until(() => reports.draft, (value) => value?.text !== undefined);
  check(
    'HTML pasted into a Draft.js composer arrives as its text',
    !draftHtml.isError && drafted?.text === 'bold part and italic part',
    JSON.stringify(drafted ?? null),
  );
  const beforeFile = reports.draft?.text;
  delete reports['draft-event'];
  const draftFile = await call('browser_paste', { tabId: richTab, ref: richComposer, file: picture });
  const fileEvent = await until(() => reports['draft-event'], (value) => value?.files?.startsWith(path.basename(picture)));
  check(
    'an image alone reaches a Draft.js composer as a file and nothing else',
    !draftFile.isError &&
      fileEvent?.types === 'Files' &&
      fileEvent.files === `${path.basename(picture)} image/png` &&
      fileEvent.text === '' &&
      fileEvent.html === '',
    JSON.stringify(fileEvent ?? null),
  );
  // Nothing is inserted for an image, so the composer keeps what it had: never the word undefined.
  const afterFile = await until(() => reports.draft?.text, (value) => value !== beforeFile, 15);
  check('and the composer did not gain the word undefined', !String(afterFile ?? '').includes('undefined'), JSON.stringify(afterFile ?? null));
  await call('browser_close_tab', { tabId: richTab });
  await call('browser_close_tab', { tabId: draftTab });

  // GitHub's comment box is a textarea with @github/paste-markdown, under a strict CSP that also
  // enforces Trusted Types.
  const githubTab = Number(/^Tab (\d+):/.exec((await call('browser_open_tab', { url: `${origin}/github` })).text)?.[1]);
  const comment = await refOn(githubTab, 'textbox "Add a comment"');
  check('the comment box has a ref', Boolean(comment), comment);
  const htmlOnly = await call('browser_paste', { tabId: githubTab, ref: comment, html: '<b>bold</b> and <a href="https://tabhand.dev">a link</a>' });
  const seenByPage = await until(() => reports['github-paste'], (value) => value?.html?.includes('a link'));
  check(
    "GitHub's paste handler is given the HTML alone, with no text/plain to read",
    seenByPage?.types === 'text/html' &&
      seenByPage.text === '' &&
      seenByPage.html === '<b>bold</b> and <a href="https://tabhand.dev">a link</a>',
    JSON.stringify(seenByPage ?? null),
  );
  const filled = await until(() => reports.github, (value) => value?.value?.includes('bold and a link'));
  check('HTML alone pasted into a textarea leaves its text', filled?.value === 'bold and a link', JSON.stringify(filled ?? null));
  check(
    'and the result says Tabhand inserted the text, and what the field holds',
    /Tabhand inserted the text/.test(htmlOnly.text) && htmlOnly.text.includes('The field now reads "bold and a link".'),
    htmlOnly.text,
  );
  delete reports['github-taken'];
  const markdown = await call('browser_paste', { tabId: githubTab, ref: comment, text: 'a link', html: '<a href="https://tabhand.dev">a link</a>' });
  const converted = await until(() => reports.github, (value) => value?.value?.includes('[a link](https://tabhand.dev/)'));
  check(
    "text and HTML together let GitHub's paste handler make a markdown link",
    !markdown.isError && converted?.value?.includes('[a link](https://tabhand.dev/)'),
    JSON.stringify(converted ?? null),
  );
  const taken = await until(() => reports['github-taken']?.taken, (value) => value !== undefined, 10);
  check('and the result says the page handled that paste itself', /The page handled the paste itself/.test(markdown.text) && taken === 'true', `${markdown.text} taken: ${taken}`);
  await call('browser_close_tab', { tabId: githubTab });

  // Google Docs (docs.google.com): a click on the page moves the typing into a hidden same-origin
  // frame, and the page's CSP requires Trusted Types with no default policy.
  const docsTab = Number(/^Tab (\d+):/.exec((await call('browser_open_tab', { url: `${origin}/docs` })).text)?.[1]);
  await until(() => reports['docs-ready'], (value) => value?.page === '/docs-frame');
  // The title field is in the top document, the one whose page would parse HTML for itself.
  await call('browser_click', { tabId: docsTab, x: 120, y: 40 });
  const trusted = await call('browser_paste', { tabId: docsTab, html: '<p>Hello</p><p>world</p>' });
  const titled = await until(() => reports['docs-title']?.value, (value) => value !== undefined);
  check(
    'HTML alone on a page that requires Trusted Types never throws, and lands as text',
    !trusted.isError && titled === 'Hello\nworld',
    trusted.isError ? trusted.text : JSON.stringify(titled ?? null),
  );
  check(
    'and the result says Tabhand inserted the text',
    !trusted.isError && /Tabhand inserted the text/.test(trusted.text) && trusted.text.includes('The field now reads "Hello\nworld".'),
    trusted.text,
  );

  // As on docs.new: clicking the page body puts the focus inside its frame.
  await call('browser_click', { tabId: docsTab, x: 200, y: 150 });
  const frameText = await call('browser_paste', { tabId: docsTab, text: 'The frame takes this' });
  const inFrame = await until(() => reports['docs-paste'], (value) => value?.text === 'The frame takes this');
  check(
    "text pasted where a same-origin frame has the focus reaches the frame's own handler",
    !frameText.isError && inFrame?.inFrame === 'true' && inFrame.text === 'The frame takes this',
    frameText.isError ? frameText.text : JSON.stringify(inFrame ?? null),
  );
  check('and the result says the page handled the paste itself', /The page handled the paste itself/.test(frameText.text), frameText.text);

  const both = await call('browser_paste', { tabId: docsTab, text: 'Both parts', html: '<b>Both parts</b>' });
  const bothSeen = await until(() => reports['docs-paste'], (value) => value?.html === '<b>Both parts</b>');
  check(
    'text and HTML together reach the frame as a real copy',
    !both.isError && bothSeen?.text === 'Both parts' && bothSeen.types === 'text/plain,text/html',
    both.isError ? both.text : JSON.stringify(bothSeen ?? null),
  );

  const richOnly = await call('browser_paste', { tabId: docsTab, html: '<p>Rich <i>text</i></p>' });
  const richSeen = await until(() => reports['docs-paste'], (value) => value?.html === '<p>Rich <i>text</i></p>');
  check(
    "HTML alone reaches the frame's handler on a Trusted Types page, without an error",
    !richOnly.isError && richSeen?.types === 'text/html' && richSeen.text === '',
    richOnly.isError ? richOnly.text : JSON.stringify(richSeen ?? null),
  );

  const frameFile = await call('browser_paste', { tabId: docsTab, file: picture });
  const fileSeen = await until(() => reports['docs-paste'], (value) => value?.file?.startsWith(path.basename(picture)));
  check(
    'an image pasted where the frame has the focus arrives as a file',
    !frameFile.isError && fileSeen?.types === 'Files' && fileSeen.file === `${path.basename(picture)} image/png ${pictureBytes.length}`,
    frameFile.isError ? frameFile.text : JSON.stringify(fileSeen ?? null),
  );

  // The same frame, with an editor that leaves the insert to Tabhand. The click goes into the frame
  // itself, as a click on an editor's text does.
  const quietTab = Number(/^Tab (\d+):/.exec((await call('browser_open_tab', { url: `${origin}/docs-quiet` })).text)?.[1]);
  await until(() => reports['docs-ready'], (value) => value?.page === '/docs-quiet-frame');
  await call('browser_click', { tabId: quietTab, x: 600, y: 300 });
  const quietText = await call('browser_paste', { tabId: quietTab, text: 'The frame keeps this' });
  const kept = await until(() => reports['docs-quiet'], (value) => value?.text?.includes('The frame keeps this'));
  check(
    "a frame editor that doesn't handle paste still gets the text inserted",
    !quietText.isError && /Tabhand inserted the text/.test(quietText.text) && kept?.text?.includes('The frame keeps this'),
    quietText.isError ? quietText.text : JSON.stringify(kept ?? null),
  );
  // Its editor is a contenteditable, but the page's Trusted Types refuse the HTML insert too, so the
  // browser's plain-text paste is what lands: the content still gets in, and no error comes back.
  const quietHtml = await call('browser_paste', { tabId: quietTab, html: '<b>Bold</b> part' });
  const bolded = await until(() => reports['docs-quiet'], (value) => value?.text?.includes('Bold part'));
  check(
    'and HTML alone on that page lands as its text, without an error',
    !quietHtml.isError && /Tabhand inserted the text/.test(quietHtml.text) && bolded?.text?.includes('Bold part'),
    quietHtml.isError ? quietHtml.text : `${JSON.stringify(bolded ?? null)} ${quietHtml.text}`,
  );

  // An editor that takes the paste itself without cancelling it, as Docs does for plain text: it
  // reads the clipboard in its paste handler and draws the text, and its hidden typing box treats a
  // keystroke as a new insertion but the browser's insert for the paste it already took as nothing
  // new. Typing the text in would draw it a second time.
  const typingTab = Number(/^Tab (\d+):/.exec((await call('browser_open_tab', { url: `${origin}/docs-typing` })).text)?.[1]);
  await until(() => reports['docs-ready'], (value) => value?.page === '/docs-typing-frame');
  await call('browser_click', { tabId: typingTab, x: 600, y: 300 });
  const plainOnly = 'tabhand paste test, plain text. ';
  const once = await call('browser_paste', { tabId: typingTab, text: plainOnly });
  const landed = await until(() => reports['docs-model'], (value) => value?.event === 'input');
  check(
    'text pasted into an editor that took it from the paste event lands exactly once',
    !once.isError && landed?.copies?.length === 1 && landed.copies[0] === plainOnly,
    once.isError ? once.text : JSON.stringify(landed ?? null),
  );
  check(
    'and the result quotes no invisible field contents',
    !once.isError && !once.text.includes('The field now reads') && !once.text.includes('\u200b'),
    once.text,
  );
  await call('browser_close_tab', { tabId: docsTab });
  await call('browser_close_tab', { tabId: quietTab });
  await call('browser_close_tab', { tabId: typingTab });

  const pasteKey = await call('browser_press_key', { tabId, key: 'Paste' });
  check(
    'pressing "Paste" points the agent at browser_paste',
    pasteKey.isError && pasteKey.text.includes("Paste isn't a key Tabhand can press. Use browser_paste."),
    pasteKey.text,
  );
  for (const [key, word] of [['Copy', "can't copy"], ['Cut', "can't cut"]]) {
    const pressed = await call('browser_press_key', { tabId, key });
    check(`pressing "${key}" says it isn't supported`, pressed.isError && pressed.text.includes(word), pressed.text);
  }

  const other = await call('browser_open_tab', { url: origin });
  const otherTab = Number(/^Tab (\d+):/.exec(other.text)?.[1]);
  const acrossTabs = await call('browser_paste', { tabId: otherTab, ref: editor, text: 'hijacked' });
  check(
    "a ref from another page is refused",
    acrossTabs.isError && /isn't from a snapshot of this page/.test(acrossTabs.text),
    acrossTabs.text,
  );
  await call('browser_close_tab', { tabId: otherTab });
} catch (error) {
  check('test run', false, error.message);
} finally {
  await client.close().catch(() => {});
  server.closeAllConnections?.();
  server.close();
  await browser.close();
}

const failed = results.filter((ok) => !ok).length;
console.log(failed ? `${failed} check(s) failed` : 'All checks passed');
process.exit(failed ? 1 : 0);
