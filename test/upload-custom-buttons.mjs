// TAB-77: browser_upload_file on a custom upload button whose click opens no file picker Tabhand can
// catch. The agent gets the page's own <input type="file"> instead: the button's label, the field
// beside it, or the only one on the page, in a shadow root, a frame of the page's own or one Chrome
// runs in another process. With two candidates and nothing to tell them apart it refuses and files
// nothing; with none, it says the page probably opens its picker with showOpenFilePicker().
//
//   node test/upload-custom-buttons.mjs

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { launchTestBrowser, sleep } from './harness.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Every field says what it was given in #report, as "id: name size".
const reporter = (input = 'document') => `
  const say = (line) => {
    const out = document.getElementById('report');
    out.textContent = out.textContent === 'Nothing yet' ? line : out.textContent + ' | ' + line;
  };
  ${input}.addEventListener('change', (event) => say(event.target.id + ': ' + [...event.target.files].map((file) => file.name + ' ' + file.size).join(', ')), true);`;

const quietButton = 'document.querySelectorAll("[data-quiet]").forEach((button) => button.addEventListener("click", (event) => event.preventDefault()));';

// A custom button: its click does nothing a file chooser could come of, so Tabhand has to look for
// the field itself.
const zones = `<!doctype html><title>Zones</title><body style="font: 16px sans-serif; padding: 24px">
  <div class="zone"><button data-quiet>Browse documents</button><input type="file" id="docs" hidden></div>
  <div class="zone"><button data-quiet>Browse avatar</button><input type="file" id="avatar" hidden></div>
  <p id="report">Nothing yet</p>
  <script>${quietButton}${reporter()}</script></body>`;

const labelled = `<!doctype html><title>Label</title><body style="font: 16px sans-serif; padding: 24px">
  <div>
    <label for="wanted" id="lbl"><span role="button" tabindex="0">Pick from label</span></label>
    <input type="file" id="wanted" hidden><input type="file" id="decoy" hidden>
  </div>
  <p id="report">Nothing yet</p>
  <script>document.getElementById('lbl').addEventListener('click', (event) => event.preventDefault());${reporter()}</script></body>`;

const far = `<!doctype html><title>Far</title><body style="font: 16px sans-serif; padding: 24px">
  <section><div><button data-quiet>Import spreadsheet</button></div></section>
  <p id="report">Nothing yet</p>
  <footer><input type="file" id="only" hidden></footer>
  <script>${quietButton}${reporter()}</script></body>`;

const shadow = `<!doctype html><title>Shadow</title><body style="font: 16px sans-serif; padding: 24px">
  <button data-quiet>Attach to shadow</button>
  <div id="host"></div>
  <p id="report">Nothing yet</p>
  <script>${quietButton}
    const root = document.getElementById('host').attachShadow({ mode: 'open' });
    root.innerHTML = '<input type="file" id="inshadow" hidden>';
    ${reporter('root')}</script></body>`;

const sameOriginFrame = `<!doctype html><title>Framed</title><body style="font: 16px sans-serif; padding: 24px">
  <button data-quiet>Attach to frame</button>
  <iframe id="inner" style="width: 300px; height: 60px" srcdoc="<input type='file' id='inframe' hidden>"></iframe>
  <p id="report">Nothing yet</p>
  <script>${quietButton}
    const inner = document.getElementById('inner');
    const wire = () => inner.contentDocument.addEventListener('change', (event) => { report.textContent = event.target.id + ': ' + [...event.target.files].map((file) => file.name + ' ' + file.size).join(', '); }, true);
    inner.addEventListener('load', wire);
    if (inner.contentDocument.readyState === 'complete' && inner.contentDocument.getElementById('inframe')) wire();</script></body>`;

const crossOriginInner = `<!doctype html><title>Other site</title><body style="font: 16px sans-serif">
  <input type="file" id="remote" hidden>
  <script>document.addEventListener('change', (event) => window.parent.postMessage({ report: event.target.id + ': ' + [...event.target.files].map((file) => file.name + ' ' + file.size).join(', ') }, '*'), true);</script></body>`;

const two = `<!doctype html><title>Two</title><body style="font: 16px sans-serif; padding: 24px">
  <button data-quiet>Attach</button>
  <p id="report">Nothing yet</p>
  <footer><input type="file" id="first" name="resume" hidden><input type="file" id="second" name="portfolio" accept=".pdf" hidden></footer>
  <script>${quietButton}${reporter()}</script></body>`;

const none = `<!doctype html><title>None</title><body style="font: 16px sans-serif; padding: 24px">
  <button id="open">Choose a file</button>
  <p id="report">Nothing yet</p>
  <script>document.getElementById('open').addEventListener('click', () => { document.getElementById('report').textContent = 'No field here'; });</script></body>`;

const other = http.createServer((_request, response) => {
  response.writeHead(200, { 'content-type': 'text/html' });
  response.end(crossOriginInner);
});
await new Promise((resolve) => other.listen(0, resolve));
const otherOrigin = `http://localhost:${other.address().port}`;

// Another site's frame: Chrome gives it a process, and a debugger session, of its own.
const crossOrigin = `<!doctype html><title>Cross</title><body style="font: 16px sans-serif; padding: 24px">
  <button data-quiet>Attach to other site</button>
  <iframe src="${otherOrigin}/" style="width: 300px; height: 60px"></iframe>
  <p id="report">Nothing yet</p>
  <script>${quietButton}
    window.addEventListener('message', (event) => { if (event.data?.report) document.getElementById('report').textContent = event.data.report; });</script></body>`;

const pages = { '/zones': zones, '/label': labelled, '/far': far, '/shadow': shadow, '/frame': sameOriginFrame, '/cross': crossOrigin, '/two': two, '/none': none };
const server = http.createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'text/html' });
  response.end(pages[request.url.split('?')[0]] ?? '');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'tabhand-upload-buttons-'));
const file = path.join(folder, 'report.txt');
fs.writeFileSync(file, 'a few bytes of nothing in particular\n');
const size = fs.statSync(file).size;

const browser = await launchTestBrowser();
const client = new Client({ name: 'upload-custom-buttons-test', version: '0' });
const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${String(detail).slice(0, 400)})` : ''}`);
};
const callTool = async (name, args) => {
  const result = await client.callTool({ name, arguments: args });
  return { error: Boolean(result.isError), text: result.content.map((item) => item.text ?? '').join('\n') };
};
const open = async (url) => Number(/^Tab (\d+):/.exec((await callTool('browser_open_tab', { url: `${origin}${url}` })).text)?.[1]);
const REPORT = /\b(\w+: report\.txt \d+(?: \| \w+: report\.txt \d+)*)/;
/** Uploads through the button named so, and reads what the page says it was given. */
async function upload(url, name) {
  const tabId = await open(url);
  const snapshot = (await callTool('browser_snapshot', { tabId })).text;
  const ref = new RegExp(`button "${name}"[^\\n]*\\[ref=(\\w+)\\]`).exec(snapshot)?.[1];
  if (!ref) return { answer: { error: true, text: `no button "${name}" in: ${snapshot.slice(0, 300)}` }, report: 'Nothing yet' };
  const answer = await callTool('browser_upload_file', { tabId, ref, paths: [file] });
  // A page that was given files says so a moment later; one that wasn't never does.
  let report = null;
  for (const deadline = Date.now() + (answer.error ? 700 : 4000); Date.now() < deadline && !report; await sleep(150)) {
    report = REPORT.exec((await callTool('browser_snapshot', { tabId })).text)?.[1] ?? null;
  }
  return { answer, report: report ?? 'Nothing yet' };
}

try {
  if (!browser.connected) throw new Error('The test browser did not connect.');
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'bin', 'tabhand.mjs'), 'mcp'], env: process.env }));

  let run = await upload('/zones', 'Browse avatar');
  check('a custom button gets the field beside it, not the first one on the page', !run.answer.error && run.report === `avatar: report.txt ${size}`, `${run.answer.text.slice(0, 120)} => ${run.report}`);
  run = await upload('/zones', 'Browse documents');
  check("and the other button gets its own", !run.answer.error && run.report === `docs: report.txt ${size}`, `${run.answer.text.slice(0, 120)} => ${run.report}`);

  run = await upload('/label', 'Pick from label');
  check("a label's field wins over another beside it", !run.answer.error && run.report === `wanted: report.txt ${size}`, `${run.answer.text.slice(0, 120)} => ${run.report}`);

  run = await upload('/far', 'Import spreadsheet');
  check('the only field on the page is used, wherever it is', !run.answer.error && run.report === `only: report.txt ${size}`, `${run.answer.text.slice(0, 120)} => ${run.report}`);

  run = await upload('/shadow', 'Attach to shadow');
  check('a field in a shadow root is found', !run.answer.error && run.report === `inshadow: report.txt ${size}`, `${run.answer.text.slice(0, 120)} => ${run.report}`);

  run = await upload('/frame', 'Attach to frame');
  check("a field in a frame of the page's own is found", !run.answer.error && run.report === `inframe: report.txt ${size}`, `${run.answer.text.slice(0, 120)} => ${run.report}`);

  run = await upload('/cross', 'Attach to other site');
  check("a field in another site's frame is found", !run.answer.error && run.report === `remote: report.txt ${size}`, `${run.answer.text.slice(0, 120)} => ${run.report}`);

  run = await upload('/two', 'Attach');
  check(
    'two fields with nothing to tell them apart: it refuses, names both, and files nothing',
    run.answer.error &&
      /won't guess which one is meant/.test(run.answer.text) &&
      run.answer.text.includes('2 file fields') &&
      run.answer.text.includes('name="resume"') &&
      run.answer.text.includes('accept=".pdf"') &&
      run.report === 'Nothing yet',
    `${run.answer.text.slice(0, 300)} => ${run.report}`,
  );

  run = await upload('/none', 'Choose a file');
  check(
    'no field at all: the error names showOpenFilePicker()',
    run.answer.error && /no <input type="file">/.test(run.answer.text) && run.answer.text.includes('showOpenFilePicker()'),
    run.answer.text,
  );
} catch (error) {
  check('test run', false, error.stack);
} finally {
  await client.close().catch(() => {});
  server.closeAllConnections?.();
  server.close();
  other.closeAllConnections?.();
  other.close();
  await browser.close();
  fs.rmSync(folder, { recursive: true, force: true });
}

const failed = results.filter((ok) => !ok).length;
console.log(failed ? `${failed} check(s) failed` : 'All checks passed');
process.exit(failed ? 1 : 0);
