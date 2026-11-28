// TAB-70: canvas apps (FigJam, Figma, a map) fill little of the accessibility tree, so agents had no
// way in. A screenshot of the visible area is now one image pixel per CSS pixel, and the click,
// hover, drag and zoom tools take those coordinates directly. The page here is a full-viewport
// canvas that logs every pointer and wheel event with its coordinates, so each tool's point can be
// checked against what the page saw. It runs at deviceScaleFactor 2, as a Retina screen does.
//
//   node test/canvas-xy.mjs

import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { launchTestBrowser, sleep } from './harness.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const canvasPage = `<!doctype html><title>Canvas board</title>
<style>
  html, body { margin: 0; height: 100%; overflow: hidden; background: #eef1f6; }
  canvas { display: block; width: 100%; height: 100%; }
  .quad { position: fixed; width: 50%; height: 50%; }
  #q1 { left: 0; top: 0 } #q2 { right: 0; top: 0 } #q3 { left: 0; bottom: 0 } #q4 { right: 0; bottom: 0 }
</style>
<canvas id="board"></canvas>
<div class="quad" id="q1"></div><div class="quad" id="q2"></div>
<div class="quad" id="q3"></div><div class="quad" id="q4"></div>
<script>
  const board = document.getElementById('board');
  const paint = () => {
    const ratio = devicePixelRatio || 1;
    board.width = Math.round(innerWidth * ratio);
    board.height = Math.round(innerHeight * ratio);
    const context = board.getContext('2d');
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, innerWidth, innerHeight);
    context.strokeStyle = '#c9d4e3';
    for (let x = 0; x < innerWidth; x += 40) { context.beginPath(); context.moveTo(x, 0); context.lineTo(x, innerHeight); context.stroke(); }
    for (let y = 0; y < innerHeight; y += 40) { context.beginPath(); context.moveTo(0, y); context.lineTo(innerWidth, y); context.stroke(); }
    context.fillStyle = '#123456';
    context.beginPath();
    context.arc(innerWidth * 0.31, innerHeight * 0.27, 14, 0, Math.PI * 2);
    context.fill();
  };
  paint();
  addEventListener('resize', paint);

  const log = [];
  let sent = '';
  const round = (value) => Math.round(value * 10) / 10;
  const report = () => {
    const line = log.join('|');
    if (line === sent) return;
    sent = line;
    fetch('/log?value=' + encodeURIComponent(line));
  };
  const note = (entry) => { log.push(entry); report(); };
  const at = (event) => round(event.clientX) + '~' + round(event.clientY);
  addEventListener('pointerdown', (event) => note('down~' + at(event) + '~' + event.button));
  addEventListener('pointerup', (event) => note('up~' + at(event) + '~' + event.button));
  addEventListener('pointermove', (event) => note('move~' + at(event) + '~' + event.buttons));
  addEventListener('click', (event) => note('click~' + at(event) + '~' + event.detail));
  addEventListener('dblclick', (event) => note('dblclick~' + at(event)));
  addEventListener('contextmenu', (event) => { event.preventDefault(); note('menu~' + at(event)); });
  addEventListener('wheel', (event) => note('wheel~' + at(event) + '~' + (event.ctrlKey ? 1 : 0) + '~' + round(event.deltaY) + '~' + round(devicePixelRatio) + '~' + round(visualViewport ? visualViewport.scale : 1)), { passive: true });
  const quads = ['q1', 'q2', 'q3', 'q4'];
  let lastQuad = null;
  for (const id of quads) {
    document.getElementById(id).addEventListener('mouseover', (event) => {
      if (lastQuad === id) return;
      lastQuad = id;
      note('over~' + at(event) + '~' + id);
    });
  }
  note('ready~' + round(devicePixelRatio) + '~' + innerWidth + '~' + innerHeight);
</script>`;

const formPage = `<!doctype html><title>A form</title>
<body style="font: 16px sans-serif; padding: 40px">
  <h1>Sign in</h1>
  <p>Words in a paragraph, so the outline has more than a line or two to read.</p>
  <p><label>Email <input placeholder="Email"></label></p>
  <p><button>Continue</button></p>
  <p>More words below the form, for the page to look like a page.</p>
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
  response.end(url.pathname === '/form' ? formPage : canvasPage);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await launchTestBrowser({ args: ['--force-device-scale-factor=2'] });
const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${String(detail).slice(0, 240)})` : ''}`);
};
const client = new Client({ name: 'tabhand-canvas-xy', version: '0' });
await client.connect(
  new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'bin/tabhand.mjs'), 'mcp', '--label', 'Claude'], env: { ...process.env } }),
);
const use = async (name, args = {}) => {
  const result = await client.callTool({ name, arguments: args });
  const text = result.content.filter((item) => item.type === 'text').map((item) => item.text).join('\n');
  return { ...result, text };
};
const tabIdOf = (text) => Number(/^Tab (\d+):/m.exec(text)?.[1]);
const logged = () => (reported.log ? reported.log.split('|') : []);
const eventsSince = async (from, least = 1) => {
  for (let i = 0; i < 60 && logged().length - from < least; i++) await sleep(50);
  await sleep(200);
  return logged().slice(from);
};
const partsOf = (events, kind) => events.map((entry) => entry.split('~')).filter((parts) => parts[0] === kind);
const near = (parts, x, y, tolerance = 2) => Math.abs(Number(parts[1]) - x) <= tolerance && Math.abs(Number(parts[2]) - y) <= tolerance;
/** A JPEG's pixel size, from its frame header. */
const imageSize = (base64) => {
  const bytes = Buffer.from(base64, 'base64');
  for (let i = 2; i + 8 < bytes.length; ) {
    if (bytes[i] !== 0xff) { i++; continue; }
    const marker = bytes[i + 1];
    const length = bytes.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { width: bytes.readUInt16BE(i + 7), height: bytes.readUInt16BE(i + 5) };
    }
    i += 2 + length;
  }
  return null;
};
const HINT = /This page draws on a canvas, so the outline can't show it\. Use browser_screenshot and click, drag or zoom by x\/y\./;

try {
  if (!browser.connected) throw new Error('The test browser did not connect.');

  const opened = await use('browser_open_tab', { url: `${base}/canvas` });
  const tabId = tabIdOf(opened.text);
  check('the canvas page opens in an agent tab', Number.isInteger(tabId), opened.text);
  for (let i = 0; i < 60 && !logged().some((entry) => entry.startsWith('ready~')); i++) await sleep(100);
  const ready = logged().find((entry) => entry.startsWith('ready~'))?.split('~') ?? [];
  const pageWidth = Number(ready[2]);
  const pageHeight = Number(ready[3]);
  check('the page sees a device pixel ratio of 2, as a Retina screen has', ready[1] === '2', `devicePixelRatio: ${ready[1]}`);

  // The screenshot states the size of its image, and the image is that size: one pixel per CSS pixel.
  const shot = await use('browser_screenshot', { tabId });
  const image = shot.content.find((item) => item.type === 'image');
  const size = /(\d+)×(\d+) px; x\/y in this image are what browser_click, browser_hover, browser_drag and browser_scroll take\./.exec(shot.text);
  const pixels = image ? imageSize(image.data) : null;
  check('a screenshot of the visible area says its size, and x/y are what the tools take', Boolean(size), shot.text);
  check(
    'the image itself is that many pixels, so a point in it is a CSS point',
    Boolean(size) && Boolean(pixels) && pixels.width === Number(size[1]) && pixels.height === Number(size[2]),
    `${pixels?.width}×${pixels?.height} px image, said ${size?.[1]}×${size?.[2]}`,
  );
  check(
    'and that size is the CSS viewport the page sees',
    Boolean(size) && Number(size[1]) === pageWidth && Number(size[2]) === pageHeight,
    `${size?.[1]}×${size?.[2]} said, page saw ${pageWidth}×${pageHeight}`,
  );
  const width = Number(size?.[1] ?? pageWidth);
  const height = Number(size?.[2] ?? pageHeight);

  // A point taken from the screenshot's own size lands on that point.
  let from = logged().length;
  let at = { x: Math.round(width * 0.31), y: Math.round(height * 0.27) };
  let clicked = await use('browser_click', { tabId, x: at.x, y: at.y });
  let events = await eventsSince(from, 2);
  let down = partsOf(events, 'down')[0];
  let up = partsOf(events, 'up')[0];
  let clicks = partsOf(events, 'click');
  check('a click by x/y lands on the point, within 2 px', !clicked.isError && Boolean(down) && near(down, at.x, at.y) && Boolean(up) && near(up, at.x, at.y), `${down?.join('~')} / ${up?.join('~')} for ${at.x},${at.y}`);
  check('and the page got a click there', clicks.length === 1 && near(clicks[0], at.x, at.y), clicks.map((parts) => parts.join('~')).join(' or '));

  // Right-click by x/y: the page's context menu, and the button released.
  from = logged().length;
  at = { x: Math.round(width * 0.62), y: Math.round(height * 0.3) };
  clicked = await use('browser_click', { tabId, x: at.x, y: at.y, button: 'right' });
  events = await eventsSince(from, 2);
  const menu = partsOf(events, 'menu')[0];
  const rightUp = partsOf(events, 'up').find((parts) => parts[3] === '2');
  check('a right-click by x/y shows the context menu at the point', !clicked.isError && Boolean(menu) && near(menu, at.x, at.y), `${menu?.join('~')} for ${at.x},${at.y}`);
  check('and the right button is let go there', Boolean(rightUp) && near(rightUp, at.x, at.y), rightUp?.join('~'));

  // Double-click by x/y.
  from = logged().length;
  at = { x: Math.round(width * 0.42), y: Math.round(height * 0.56) };
  clicked = await use('browser_click', { tabId, x: at.x, y: at.y, double: true });
  events = await eventsSince(from, 3);
  const doubled = partsOf(events, 'dblclick')[0];
  clicks = partsOf(events, 'click');
  check('a double-click by x/y reaches the page as click, click, dblclick', !clicked.isError && clicks.length === 2 && clicks.every((parts) => near(parts, at.x, at.y)) && Boolean(doubled) && near(doubled, at.x, at.y), events.join(' | '));

  // Hover by x/y: into a quadrant the pointer isn't in, so the page sees it enter there.
  await use('browser_hover', { tabId, x: Math.round(width * 0.3), y: Math.round(height * 0.25) });
  from = logged().length;
  at = { x: Math.round(width * 0.7), y: Math.round(height * 0.65) };
  const hovered = await use('browser_hover', { tabId, x: at.x, y: at.y });
  events = await eventsSince(from, 2);
  const moves = partsOf(events, 'move');
  const over = partsOf(events, 'over').at(-1);
  check('hovering by x/y moves the pointer to the point', !hovered.isError && moves.length > 0 && near(moves.at(-1), at.x, at.y), moves.at(-1)?.join('~'));
  check('and the page sees the pointer come over it there, within 4 px', Boolean(over) && Math.abs(Number(over[1]) - at.x) <= 4 && Math.abs(Number(over[2]) - at.y) <= 4, over?.join('~'));

  // Drag from a point to a point: press, moves with the button held, and let go.
  from = logged().length;
  const start = { x: Math.round(width * 0.2), y: Math.round(height * 0.2) };
  const end = { x: Math.round(width * 0.5), y: Math.round(height * 0.45) };
  const dragged = await use('browser_drag', { tabId, x: start.x, y: start.y, toX: end.x, toY: end.y });
  events = await eventsSince(from, 3);
  down = partsOf(events, 'down')[0];
  up = partsOf(events, 'up')[0];
  const held = partsOf(events, 'move').filter((parts) => parts[3] === '1');
  check('a drag by x/y presses at the start point', !dragged.isError && Boolean(down) && down[3] === '0' && near(down, start.x, start.y), down?.join('~'));
  check('moves with the button held along the way', held.length >= 2, `${held.length} moves held`);
  check('and lets go at toX/toY', Boolean(up) && up[3] === '0' && near(up, end.x, end.y), up?.join('~'));
  check('the result says where it dragged from and to', /^Dragged from \(\d+, \d+\) to \(\d+, \d+\)\./.test(dragged.text), dragged.text.split('\n')[0]);

  // Zoom: the page sees the Control wheel a trackpad pinch sends, at the point, and Chrome's own
  // page zoom stays where it was.
  from = logged().length;
  at = { x: Math.round(width * 0.35), y: Math.round(height * 0.4) };
  const zoomedIn = await use('browser_scroll', { tabId, zoom: 'in', x: at.x, y: at.y });
  events = await eventsSince(from);
  let wheel = partsOf(events, 'wheel')[0];
  check('zooming in sends a wheel turn with Control at the point', !zoomedIn.isError && Boolean(wheel) && wheel[3] === '1' && Number(wheel[4]) < 0 && near(wheel, at.x, at.y), wheel?.join('~'));
  check('and Chrome\'s own page zoom is unchanged', wheel?.[5] === '2' && wheel?.[6] === '1', `${wheel?.[5]}×, scale ${wheel?.[6]}`);

  from = logged().length;
  const zoomedOut = await use('browser_scroll', { tabId, zoom: 'out' });
  events = await eventsSince(from);
  wheel = partsOf(events, 'wheel')[0];
  check(
    'zooming out turns the wheel with Control at the viewport centre by default',
    !zoomedOut.isError && Boolean(wheel) && wheel[3] === '1' && Number(wheel[4]) > 0 && near(wheel, width / 2, height / 2, 3),
    wheel?.join('~'),
  );

  // Points outside the window are refused, plainly.
  const outside = await use('browser_click', { tabId, x: -5, y: 10 });
  check('a point left of the window is refused', outside.isError && /outside the page/.test(outside.text), outside.text);
  const beyond = await use('browser_click', { tabId, x: width + 10, y: height + 10 });
  check('a point past its bottom right is refused', beyond.isError && /outside the page/.test(beyond.text), beyond.text);
  const noDrop = await use('browser_drag', { tabId, x: 20, y: 20, toX: width + 10, toY: 20 });
  check('a drag that would let go outside is refused', noDrop.isError && /outside the page/.test(noDrop.text), noDrop.text);

  // The snapshot says what to do with a canvas page, and a normal page doesn't get the line.
  const snapshot = await use('browser_snapshot', { tabId });
  check('the canvas page\'s snapshot carries the canvas hint', !snapshot.isError && HINT.test(snapshot.text), snapshot.text.slice(-160));
  const form = await use('browser_open_tab', { url: `${base}/form` });
  const formTab = tabIdOf(form.text);
  const formSnapshot = await use('browser_snapshot', { tabId: formTab });
  check('a normal form page reads as usual, with no canvas hint', !formSnapshot.isError && /button "Continue"/.test(formSnapshot.text) && !HINT.test(formSnapshot.text), formSnapshot.text.slice(0, 200));

  // A whole-page shot says its points are page coordinates, not viewport x/y.
  const whole = await use('browser_screenshot', { tabId, fullPage: true });
  check(
    'a full-page screenshot says its points are page coordinates',
    !whole.isError && /whole page, so points in it are page coordinates/.test(whole.text) && !/x\/y in this image are what/.test(whole.text),
    whole.text,
  );

  // The tools offer the new inputs to agents.
  const tools = (await client.listTools()).tools;
  const fields = (name) => tools.find((tool) => tool.name === name)?.inputSchema.properties ?? {};
  check('browser_click takes x and y', fields('browser_click').x?.type === 'number' && fields('browser_click').y?.type === 'number', JSON.stringify(Object.keys(fields('browser_click'))));
  check('browser_hover takes x and y', fields('browser_hover').x?.type === 'number' && fields('browser_hover').y?.type === 'number', JSON.stringify(Object.keys(fields('browser_hover'))));
  check(
    'browser_drag takes x/y and toX/toY',
    ['x', 'y', 'toX', 'toY'].every((name) => fields('browser_drag')[name]?.type === 'number'),
    JSON.stringify(Object.keys(fields('browser_drag'))),
  );
  check(
    'browser_scroll takes zoom with a point',
    fields('browser_scroll').zoom?.enum?.join(',') === 'in,out' && fields('browser_scroll').x?.type === 'number' && fields('browser_scroll').y?.type === 'number',
    JSON.stringify(Object.keys(fields('browser_scroll'))),
  );
  const instructions = client.getInstructions() ?? '';
  check('the agent instructions stay within 2,048 characters', instructions.length < 2048, `${instructions.length} chars`);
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
