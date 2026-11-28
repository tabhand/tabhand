// Keys an agent presses reach the page as Chrome's own (key, code and modifiers), including modifier
// keys on their own, F1 to F12, and the punctuation keys sites watch for shortcuts such as Meta+=.
// Clicks can be right ones, which show the context menu and are not a click, or double ones, which
// the page sees as click, click, dblclick. Both work by ref and by text.
//
//   node test/keys-and-clicks.mjs

import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { BridgeClient } from '../src/bridge-client.mjs';
import { launchTestBrowser, sleep } from './harness.mjs';

const page = `<!doctype html><title>Keys and clicks</title>
<style>
  body { font: 16px sans-serif; padding: 40px }
  button { display: block; margin: 10px 0; padding: 8px 14px; font: inherit }
</style>
<body>
  <button id="right-ref">Right by ref</button>
  <button id="right-text">Right by text</button>
  <button id="double-ref">Double by ref</button>
  <button id="double-text">Double by text</button>
  <script>
    const log = [];
    let sent = '';
    const report = () => {
      const line = log.join('|');
      if (line === sent) return;
      sent = line;
      fetch('/log?value=' + encodeURIComponent(line));
    };
    const idOf = (event) => event.target.closest?.('button')?.id ?? 'page';
    document.addEventListener('keydown', (event) => {
      const held = [['shift', event.shiftKey], ['control', event.ctrlKey], ['alt', event.altKey], ['meta', event.metaKey]]
        .filter(([, down]) => down)
        .map(([name]) => name);
      log.push('keydown~' + event.key + '~' + event.code + '~' + (held.join('+') || 'none'));
      report();
    });
    // The page's own menu, so Chrome's menu doesn't come up in the test browser.
    document.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      log.push('contextmenu~' + idOf(event));
      report();
    });
    // A real right-click lets go of the button: on mouseup, buttons says which are still held, none.
    document.addEventListener('mouseup', (event) => {
      if (event.button !== 2) return;
      log.push('mouseup~buttons' + event.buttons);
      report();
    });
    document.addEventListener('click', (event) => {
      log.push('click~' + idOf(event));
      report();
    });
    document.addEventListener('dblclick', (event) => {
      log.push('dblclick~' + idOf(event));
      report();
    });
  </script>
</body>`;

const reported = { log: '' };
const server = http.createServer((request, response) => {
  const url = new URL(request.url, 'http://localhost');
  if (url.pathname === '/log') {
    // Reports can arrive out of order; the log only grows, so keep the longest.
    const value = url.searchParams.get('value') ?? '';
    if (value.length >= reported.log.length) reported.log = value;
    response.end();
    return;
  }
  response.writeHead(200, { 'content-type': 'text/html' });
  response.end(page);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

const browser = await launchTestBrowser();
const bridge = new BridgeClient({ sessionId: crypto.randomUUID(), label: 'Claude', theme: 'claude' });
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let mcp = null;
const results = [];
const check = (name, ok, detail) => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  (${detail})`);
};
const logged = () => (reported.log ? reported.log.split('|') : []);
/** What the page logged from `from` on, once `least` events are in and any straggler has landed. */
const eventsSince = async (from, least = 1) => {
  for (let i = 0; i < 60 && logged().length - from < least; i++) await sleep(50);
  await sleep(150);
  return logged().slice(from);
};
const refOf = (snapshot, pattern) => pattern.exec(snapshot)?.[1];

try {
  if (!browser.connected) throw new Error('The test browser did not connect.');
  const { tabId } = await bridge.request('open_tab', { url: `http://127.0.0.1:${server.address().port}/` });
  const { snapshot } = await bridge.request('snapshot', { tabId });

  /** Presses a combo and gives the page's last keydown entry for it. */
  const pressed = async (combo) => {
    const from = logged().length;
    await bridge.request('press_key', { tabId, key: combo });
    const events = await eventsSince(from);
    return events.at(-1) ?? '(nothing)';
  };

  // Keys pressed on their own, with the modifier bit of a modifier key set while it is down.
  const single = [
    ['Shift', 'keydown~Shift~ShiftLeft~shift'],
    ['Control', 'keydown~Control~ControlLeft~control'],
    ['Alt', 'keydown~Alt~AltLeft~alt'],
    ['Meta', 'keydown~Meta~MetaLeft~meta'],
    ['Insert', 'keydown~Insert~Insert~none'],
    ...Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, `keydown~F${i + 1}~F${i + 1}~none`]),
  ];
  for (const [combo, expected] of single) {
    const heard = await pressed(combo);
    check(`${combo} reaches the page with its own key and code`, heard === expected, heard);
  }

  // Punctuation: the DOM code and key code sites match shortcuts against.
  const punctuation = [
    ['=', 'Equal'],
    [',', 'Comma'],
    ['.', 'Period'],
    ['/', 'Slash'],
    [';', 'Semicolon'],
    ["'", 'Quote'],
    ['[', 'BracketLeft'],
    [']', 'BracketRight'],
    ['\\', 'Backslash'],
    ['-', 'Minus'],
    ['`', 'Backquote'],
  ];
  for (const [key, code] of punctuation) {
    const heard = await pressed(key);
    check(`"${key}" reaches the page as ${code}`, heard === `keydown~${key}~${code}~none`, heard);
  }

  for (let digit = 0; digit <= 9; digit++) {
    const heard = await pressed(String(digit));
    check(`"${digit}" reaches the page as Digit${digit}`, heard === `keydown~${digit}~Digit${digit}~none`, heard);
  }

  // Page shortcuts: the key and code arrive together with the modifier that was held.
  for (const [combo, expected, held] of [
    ['Meta+=', 'keydown~=~Equal~meta', 'Meta'],
    ['Control+,', 'keydown~,~Comma~control', 'Control'],
  ]) {
    const heard = await pressed(combo);
    check(`${combo} reaches the page as ${held} plus its key`, heard === expected, heard);
  }

  /** Clicks and gives every event the page logged for it. */
  const clicked = async (args, least = 1) => {
    const from = logged().length;
    await bridge.request('click', { tabId, ...args });
    return eventsSince(from, least);
  };
  const rightRef = refOf(snapshot, /button "Right by ref" \[ref=(e\d+)\]/);
  const doubleRef = refOf(snapshot, /button "Double by ref" \[ref=(e\d+)\]/);

  let events = await clicked({ ref: rightRef });
  check('a plain click is still one click', events.join('|') === 'click~right-ref', events.join('|') || '(nothing)');

  events = await clicked({ ref: rightRef, button: 'right' }, 2);
  check('a right-click by ref shows the context menu, lets go of the button and is not a click', events.join('|') === 'contextmenu~right-ref|mouseup~buttons0', events.join('|') || '(nothing)');

  events = await clicked({ text: 'Right by text', button: 'right' }, 2);
  check('a right-click by text shows the context menu for that element', events.join('|') === 'contextmenu~right-text|mouseup~buttons0', events.join('|') || '(nothing)');

  events = await clicked({ ref: doubleRef, double: true }, 3);
  check('a double-click by ref is click, click, dblclick', events.join('|') === 'click~double-ref|click~double-ref|dblclick~double-ref', events.join('|') || '(nothing)');

  events = await clicked({ text: 'Double by text', double: true }, 3);
  check('a double-click by text is click, click, dblclick', events.join('|') === 'click~double-text|click~double-text|dblclick~double-text', events.join('|') || '(nothing)');

  // What the agent is offered: the new keys and click options are in the tools' own descriptions.
  mcp = new Client({ name: 'tabhand-keys-and-clicks', version: '0' });
  await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'bin', 'tabhand.mjs'), 'mcp', '--label', 'Claude'], env: { ...process.env } }));
  const tools = (await mcp.listTools()).tools;
  const clickTool = tools.find((tool) => tool.name === 'browser_click');
  const pressTool = tools.find((tool) => tool.name === 'browser_press_key');
  check(
    'browser_click offers button and double',
    clickTool?.inputSchema.properties.button?.enum?.join(',') === 'left,right' && clickTool?.inputSchema.properties.double?.type === 'boolean',
    JSON.stringify(Object.keys(clickTool?.inputSchema.properties ?? {})),
  );
  check(
    'browser_press_key lists the keys it takes',
    ['Shift', 'Control', 'Alt', 'Meta', 'F1 to F12', 'Insert', 'Meta+='].every((name) => pressTool?.description.includes(name)),
    pressTool?.description ?? '(no tool)',
  );
} catch (error) {
  check('test run', false, error.message);
} finally {
  await mcp?.close().catch(() => {});
  bridge.close();
  server.close();
  await browser.close();
  console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
  process.exit(results.every(Boolean) ? 0 : 1);
}
