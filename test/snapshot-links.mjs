// browser_snapshot's links option (TAB-85): each link's line ends with where it goes, as a path
// within its own site or the whole address for another site, and that holds inside a cross-origin
// frame, with find and with interactiveOnly. Links off (or left out) give the outline it has always
// been, down to the line, and an older Tabhand in Chrome that ignores the option is told, not
// silently skipped.
//
//   node test/snapshot-links.mjs

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { launchTestBrowser } from './harness.mjs';
import { readMessages, writeMessage } from '../src/native-messaging.mjs';
import { VERSION } from '../src/version.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LONG_TARGET = `https://example.com/${'segment-'.repeat(30)}end`;
const MAX_URL_CHARS = 150;

// The frame's own site, set once the top page's server is listening (the frame links back to it).
let topOrigin = '';
const framePage = () => `<!doctype html><title>Frame with links</title>
<body style="font: 16px sans-serif; padding: 20px">
  <h2>Frame heading</h2>
  <p><a href="/frame/page?x=1#y">Inside the frame</a></p>
  <p><a href="${topOrigin}/frame-neighbour">Back on the top page's site</a></p>
</body>`;

const frameServer = http.createServer((_request, response) => {
  response.writeHead(200, { 'content-type': 'text/html' });
  response.end(framePage());
});
// All interfaces, so the page can be reached as localhost while the top page is on 127.0.0.1:
// those are two sites, so Chrome gives the frame a process of its own.
await new Promise((resolve) => frameServer.listen(0, resolve));
const frameOrigin = `http://localhost:${frameServer.address().port}`;

const topPage = `<!doctype html><title>Links page</title>
<body style="font: 16px sans-serif; padding: 20px">
  <h1>Links page</h1>
  <p><a href="/superdopebadboy/status/1863?ref=feed#replies">Mustafa's post</a></p>
  <p><a href="https://example.com/other?x=1#frag">Another site</a></p>
  <p><a href="javascript:void(0)">Runs a script</a></p>
  <p><a href="${LONG_TARGET}">A very long link</a></p>
  <p><a href="#section">Jump to a section</a></p>
  <p><button>Plain button</button></p>
  <p><a href="/with-image"><img src="/pic.png" alt="A picture link"></a></p>
  <p><img src="/plain.png" alt="A plain image"></p>
  <iframe src="${frameOrigin}/frame" style="width: 600px; height: 160px; border: 2px solid #999"></iframe>
</body>`;
const topServer = http.createServer((_request, response) => {
  response.writeHead(200, { 'content-type': 'text/html' });
  response.end(topPage);
});
await new Promise((resolve) => topServer.listen(0, '127.0.0.1', resolve));
topOrigin = `http://127.0.0.1:${topServer.address().port}`;

const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${String(detail).slice(0, 240)})` : ''}`);
};
const agent = async (label, env = process.env) => {
  const client = new Client({ name: 'tabhand-snapshot-links', version: '0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'bin', 'tabhand.mjs'), 'mcp', '--label', label], env }));
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    return { error: Boolean(result.isError), text: result.content.map((item) => item.text ?? '').join('\n') };
  };
  return { client, call };
};
/** The outline a snapshot result carries, under the tab's line. */
const outlineOf = (text) => text.slice(text.indexOf('\n\n') + 2);
/** The one line that names a link, and the address after it, if any. */
const linkLine = (outline, name) => outline.split('\n').find((line) => line.includes(` link "${name}"`));
const addressOf = (line) => / → (.*)$/.exec(line ?? '')?.[1];
const withoutAddresses = (outline) => outline.split('\n').map((line) => line.replace(/ → .*$/, ''));
const sameLines = (a, b) => a.length === b.length && a.every((line, i) => line === b[i]);

/** A Tabhand in Chrome from before link addresses: it answers a snapshot but never says `links`. */
function oldExtension() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabhand-links-old-'));
  const env = { ...process.env, TABHAND_DATA_DIR: dataDir, TABHAND_HOME: dataDir, TABHAND_SESSION_GRACE_MS: '400', TABHAND_RECONNECT_GRACE_MS: '400' };
  delete env.TABHAND_HELPER_VERSION;
  const host = spawn(process.execPath, [path.join(root, 'bin', 'tabhand.mjs'), 'host', `chrome-extension://${'a'.repeat(32)}/`], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  readMessages(host.stdout, (message) => {
    if (message.type !== 'request') return;
    const page = { tabId: 1, title: 'Old page', url: 'https://example.com/' };
    const reply =
      message.cmd === 'open_tab' || message.cmd === 'snapshot'
        ? { ok: true, result: { ...page, ...(message.cmd === 'snapshot' ? { snapshot: '- link "Old link" [ref=e1]', narrowed: false } : {}) } }
        : { ok: false, error: `Unknown command: ${message.cmd}` };
    writeMessage(host.stdin, { type: 'response', id: message.id, ...reply });
  });
  writeMessage(host.stdin, { type: 'hello', version: VERSION, profile: { id: 'aaaa1111', name: 'Old' } });
  return { dataDir, host, env };
}

const browser = await launchTestBrowser({ args: ['--remote-debugging-port=0'] });
let old = null;

/** Stops the stand-in host and waits for it to exit before its folder goes, since it writes there until it does. */
async function stopOld() {
  if (!old) return;
  const { host, dataDir } = old;
  old = null;
  const exited = host.exitCode === null && host.signalCode === null ? new Promise((resolve) => host.once('exit', resolve)) : Promise.resolve();
  host.kill();
  await exited;
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
let client = null;
let oldClient = null;
try {
  if (!browser.connected) throw new Error('The test browser did not connect.');
  const agentClient = await agent('Links');
  client = agentClient.client;
  const call = agentClient.call;

  const { tools } = await client.listTools();
  const snapshotTool = tools.find((tool) => tool.name === 'browser_snapshot');
  const instructions = client.getInstructions() ?? '';
  check(
    'browser_snapshot takes an optional links flag, and the instructions still fit',
    snapshotTool?.inputSchema.properties.links?.type === 'boolean' && instructions.length < 2048,
    `${snapshotTool?.inputSchema.properties.links?.type}, ${instructions.length} chars`,
  );

  const opened = await call('browser_open_tab', { url: topOrigin });
  const tabId = Number(/^Tab (\d+):/.exec(opened.text)?.[1]);
  check('the page opens', Number.isInteger(tabId) && !opened.error, opened.text.split('\n')[0]);

  const plain = outlineOf((await call('browser_snapshot', { tabId })).text);
  const off = outlineOf((await call('browser_snapshot', { tabId, links: false })).text);
  const linked = outlineOf((await call('browser_snapshot', { tabId, links: true })).text);
  check(
    'a snapshot with links left out is the outline it has always been',
    plain === off && /- link "Mustafa's post" \[ref=e\d+\]$/m.test(plain) && !plain.includes(' → '),
    plain.split('\n').find((line) => line.includes('Mustafa')) ?? '(no link line)',
  );

  check(
    'a same-site link shows as its path, query and hash',
    /^ *- link "Mustafa's post" \[ref=e\d+\] → \/superdopebadboy\/status\/1863\?ref=feed#replies$/m.test(linked),
    linkLine(linked, "Mustafa's post"),
  );
  check(
    'a link to another site shows its whole address',
    addressOf(linkLine(linked, 'Another site')) === 'https://example.com/other?x=1#frag',
    linkLine(linked, 'Another site'),
  );
  check(
    'a javascript: link shows no address',
    Boolean(linkLine(linked, 'Runs a script')) && addressOf(linkLine(linked, 'Runs a script')) === undefined,
    linkLine(linked, 'Runs a script'),
  );
  check(
    'a very long address is cut the way long names are, and says so',
    addressOf(linkLine(linked, 'A very long link')) === `${LONG_TARGET.slice(0, MAX_URL_CHARS)}…`,
    addressOf(linkLine(linked, 'A very long link')),
  );
  check('a link within the page shows as its hash', addressOf(linkLine(linked, 'Jump to a section')) === '/#section', linkLine(linked, 'Jump to a section'));
  check(
    'images keep no address of their own',
    addressOf(linkLine(linked, 'A picture link')) === '/with-image' && !linked.includes('pic.png') && !linked.includes('plain.png'),
    linked.split('\n').filter((line) => /pic\.png|plain\.png|picture link/.test(line)).join(' / '),
  );
  check(
    'a link inside a cross-origin frame shows its path against the frame\'s own site',
    /^ *- link "Inside the frame" \[ref=f\d+e\d+\] → \/frame\/page\?x=1#y$/m.test(linked),
    linkLine(linked, 'Inside the frame'),
  );
  check(
    'and a link from the frame to the top page\'s site shows its whole address',
    addressOf(linkLine(linked, "Back on the top page's site")) === `${topOrigin}/frame-neighbour`,
    linkLine(linked, "Back on the top page's site"),
  );
  check('the addresses are the only difference from links off', sameLines(withoutAddresses(linked), plain.split('\n')), `${linked.split('\n').length} lines`);

  const found = outlineOf((await call('browser_snapshot', { tabId, links: true, find: "Mustafa's post" })).text);
  const foundByAddress = outlineOf((await call('browser_snapshot', { tabId, links: true, find: 'superdopebadboy' })).text);
  check(
    'find keeps the address on the line it keeps',
    /- link "Mustafa's post" \[ref=e\d+\] → \/superdopebadboy\/status\/1863\?ref=feed#replies/.test(found) && !found.includes('Another site'),
    found,
  );
  check('find also matches the address itself', /Mustafa's post/.test(foundByAddress), foundByAddress);

  const flat = outlineOf((await call('browser_snapshot', { tabId, links: true, interactiveOnly: true })).text);
  const flatPlain = outlineOf((await call('browser_snapshot', { tabId, interactiveOnly: true })).text);
  check(
    'interactiveOnly keeps the addresses too, as a flat list',
    /^- link "Mustafa's post" \[ref=e\d+\] → \/superdopebadboy\/status\/1863\?ref=feed#replies$/m.test(flat) &&
      flat.split('\n').every((line) => /^- heading |\[ref=(?:f\d+)?e\d+\]/.test(line)) &&
      sameLines(withoutAddresses(flat), flatPlain.split('\n')),
    flat.split('\n').slice(0, 3).join(' / '),
  );

  // An older Tabhand in Chrome ignores the option, so the agent hears why the addresses are missing.
  old = oldExtension();
  oldClient = await agent('Links old', old.env);
  const oldOpened = await oldClient.call('browser_open_tab', { url: 'https://example.com/' });
  const oldTab = Number(/^Tab (\d+):/.exec(oldOpened.text)?.[1]);
  const asked = await oldClient.call('browser_snapshot', { tabId: oldTab, links: true });
  const notAsked = await oldClient.call('browser_snapshot', { tabId: oldTab });
  check(
    'an older extension makes the result say the addresses need a newer one',
    /Showing link addresses needs Tabhand \d+\.\d+\.\d+ in Chrome, and Chrome has an older one\./.test(asked.text) &&
      asked.text.includes('chrome://extensions') &&
      asked.text.includes('- link "Old link" [ref=e1]'),
    asked.text,
  );
  check('and nothing of the sort when links are not asked for', !notAsked.text.includes('Showing link addresses'), notAsked.text);
  await oldClient.client.close();
  oldClient = null;
  await stopOld();
} catch (error) {
  check('test run', false, error.stack);
} finally {
  await oldClient?.client.close().catch(() => {});
  await client?.close().catch(() => {});
  await stopOld();
  topServer.closeAllConnections?.();
  topServer.close();
  frameServer.closeAllConnections?.();
  frameServer.close();
  await browser.close();
}

const failed = results.filter((ok) => !ok).length;
console.log(failed ? `${failed} check(s) failed` : 'All checks passed');
process.exit(failed ? 1 : 0);
