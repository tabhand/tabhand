// browser_paste: text, HTML and files reach a page the way Cmd+V does. A page that handles paste
// itself gets the event, with the clipboard's data; one that doesn't gets the content inserted by
// the browser's own path, so a plain field still fills. A missing file and pressing "Paste" give
// the agent something to do instead.
//
//   node test/paste.mjs

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { launchTestBrowser, sleep } from './harness.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const picture = path.join(root, 'extension', 'icons', '128.png');
const page = `<!doctype html><title>Paste</title><body style="font: 16px sans-serif; padding: 40px">
  <p><label>Headline <input id="headline"></label></p>
  <p><label>Notes <textarea id="notes"></textarea></label></p>
  <p><div id="editor" contenteditable="true" role="textbox" aria-label="Editor" style="min-height: 60px; border: 1px solid #999; padding: 8px"></div></p>
  <p><div id="drop" tabindex="0" role="button" aria-label="Drop zone" style="min-height: 60px; border: 1px dashed #999; padding: 8px">Drop zone</div></p>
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

/** What the pages last reported: each endpoint keeps the newest report, whichever request lands first. */
const state = { fields: {}, editor: {}, pasted: {}, seq: { fields: 0, editor: 0, pasted: 0 } };
const server = http.createServer((request, response) => {
  const url = new URL(request.url, 'http://localhost');
  if (request.method === 'POST') {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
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
  response.writeHead(200, { 'content-type': 'text/html' });
  response.end(page);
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

try {
  if (!browser.connected) throw new Error('The test browser did not connect.');
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'bin', 'tabhand.mjs'), 'mcp'], env: process.env }));

  const { tools } = await client.listTools();
  const pasteTool = tools.find((tool) => tool.name === 'browser_paste');
  const instructions = client.getInstructions() ?? '';
  check('browser_paste is in the tool list, and the instructions still fit', Boolean(pasteTool) && instructions.length < 2048, `${tools.length} tools, ${instructions.length} chars`);

  const opened = await call('browser_open_tab', { url: origin });
  const tabId = Number(/^Tab (\d+):/.exec(opened.text)?.[1]);
  const snapshot = await call('browser_snapshot', { tabId });
  const ref = (pattern) => new RegExp(`${pattern}[^\\n]*\\[ref=(e\\d+)\\]`).exec(snapshot.text)?.[1];
  const headline = ref('textbox "Headline"');
  const notes = ref('textbox "Notes"');
  const editor = ref('textbox "Editor"');
  const drop = ref('"Drop zone"');
  check('each paste target has a ref', Boolean(headline && notes && editor && drop), `${headline}, ${notes}, ${editor}, ${drop}`);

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

  const pictureBytes = fs.readFileSync(picture);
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
