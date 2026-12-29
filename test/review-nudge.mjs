// The review nudge in the toolbar panel: a star strip at the bottom, shown after an agent has
// finished five steps in this profile and gone for good once a star or the × is pressed. The count lives in
// chrome.storage.local and nowhere else. Checks the threshold and what counts, then runs it in a
// throwaway Chrome for Testing profile: real steps from an agent, the panel before and after the
// fifth, the five stars (at rest and under the pointer), the × button, a reopened panel, and a screenshot of the panel with the
// nudge (TABHAND_SHOTS picks the folder, /tmp by default).
//
//   node test/review-nudge.mjs

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { DISMISSED_KEY, NUDGE_AFTER_RUNS, RUNS_KEY, countsAsRun, nudgeDue, runCounter } from '../extension/review-nudge.js';
import { browserDevTools, launchTestBrowser, sleep } from './harness.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// The id the manifest's key pins for the copy loaded by hand.
const EXTENSION_ID = 'hbfnkakpdogiidhdmhhcifeegekkoaep';
const REVIEWS = 'https://chromewebstore.google.com/detail/tabhand/gcpbhianocgipfljeephofdmbpahkmei/reviews';
const shots = process.env.TABHAND_SHOTS ?? (process.platform === 'win32' ? os.tmpdir() : '/tmp');
const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${String(detail).slice(0, 260)})` : ''}`);
};
const until = async (condition, ms = 8000) => {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(100)) {
    const value = await condition().catch(() => false);
    if (value) return value;
  }
  return false;
};

// ---------------------------------------------------------------- without a browser
check('it shows from five finished steps', NUDGE_AFTER_RUNS === 5 && !nudgeDue({ [RUNS_KEY]: 4 }) && nudgeDue({ [RUNS_KEY]: 5 }) && nudgeDue({ [RUNS_KEY]: 40 }));
check('not before any, and not with an empty or unreadable store', !nudgeDue({}) && !nudgeDue(undefined) && !nudgeDue({ [RUNS_KEY]: 'many' }));
check('never once dismissed', !nudgeDue({ [RUNS_KEY]: 40, [DISMISSED_KEY]: true }));
check("Tabhand's own housekeeping isn't a step an agent finished", ['diagnostics', 'timing', 'baseline_timing', 'simulate_detach', 'list_tabs', 'reload_extension', 'upload_part'].every((cmd) => !countsAsRun(cmd)));
check("an agent's steps are", ['open_tab', 'navigate', 'snapshot', 'click', 'type', 'upload_files', 'screenshot', 'close_tab'].every(countsAsRun));

/** The slice of chrome.storage.local the counter uses. */
const fakeStorage = (initial = {}) => {
  const data = { ...initial };
  const writes = [];
  return {
    data,
    writes,
    get: async (key) => ({ [key]: data[key] }),
    set: async (values) => {
      writes.push(values);
      Object.assign(data, values);
    },
  };
};
{
  const storage = fakeStorage({ [RUNS_KEY]: 2 });
  const counter = runCounter(storage);
  await counter.note('list_tabs');
  const count = await counter.note('navigate');
  check('the count carries on from storage, and skips housekeeping', count === 3 && storage.data[RUNS_KEY] === 3 && storage.writes.length === 1, JSON.stringify(storage.data));
}
{
  const storage = fakeStorage();
  const counter = runCounter(storage);
  await Promise.all(Array.from({ length: 20 }, () => counter.note('click')));
  check('steps that finish together are all counted, and it stops writing at the threshold', storage.data[RUNS_KEY] === NUDGE_AFTER_RUNS && storage.writes.length === NUDGE_AFTER_RUNS, `${storage.data[RUNS_KEY]}, ${storage.writes.length} writes`);
}
{
  const failing = { get: async () => ({}), set: async () => Promise.reject(new Error('quota')) };
  const counter = runCounter(failing);
  const count = await counter.note('click');
  check('a store that fails never fails the step', count === 0);
}

check(
  'the counter has no way to send anything anywhere',
  !/\b(fetch|XMLHttpRequest|sendBeacon|WebSocket|EventSource)\b|chrome\.runtime\.(connect|sendMessage)|chrome\.storage\.sync/.test(fs.readFileSync(path.join(root, 'extension', 'review-nudge.js'), 'utf8')),
);

// ---------------------------------------------------------------- in Chrome
const server = http.createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'text/html' });
  response.end(`<!doctype html><title>Page ${request.url}</title><h1>Hello from ${request.url}</h1>`);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

const browser = await launchTestBrowser({ args: ['--remote-debugging-port=0'] });
const client = new Client({ name: 'review-nudge-test', version: '0' });
let devtools;
try {
  if (!browser.connected) throw new Error('The test browser did not connect.');
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'bin', 'tabhand.mjs'), 'mcp', '--label', 'Claude', '--theme', 'claude'], env: { ...process.env } }));
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    return { error: Boolean(result.isError), text: result.content.map((item) => item.text ?? '').join('\n') };
  };
  devtools = await browserDevTools(browser.profile);
  const attach = async (targetId) => (await devtools.send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  const evaluate = async (sessionId, expression) => {
    const { result, exceptionDetails } = await devtools.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  const { targetInfos } = await devtools.send('Target.getTargets');
  const worker = targetInfos.find((target) => target.type === 'service_worker' && target.url.startsWith(`chrome-extension://${EXTENSION_ID}/`));
  const sw = await attach(worker.targetId);
  const stored = () => evaluate(sw, `chrome.storage.local.get(['${RUNS_KEY}', '${DISMISSED_KEY}'])`);
  const runs = async () => (await stored())[RUNS_KEY] ?? 0;
  const openPanel = async () => {
    const { targetId } = await devtools.send('Target.createTarget', { url: `chrome-extension://${EXTENSION_ID}/panel.html`, background: true });
    const session = await attach(targetId);
    // Wait for the panel to have drawn once: it takes the profile's state from the worker.
    await until(() => evaluate(session, `document.getElementById('headline').textContent !== ''`));
    return {
      targetId,
      session,
      read: () =>
        evaluate(
          session,
          `(() => {
            const bar = document.getElementById('review');
            const box = bar.getBoundingClientRect();
            const stars = [...bar.querySelectorAll('.star')];
            const dismiss = document.getElementById('review-dismiss').getBoundingClientRect();
            const inside = [...bar.children, ...stars].every((el) => {
              const r = el.getBoundingClientRect();
              return r.left >= box.left - 0.5 && r.right <= box.right + 0.5 && r.top >= box.top - 0.5 && r.bottom <= box.bottom + 0.5;
            });
            return {
              shown: !bar.hidden && box.height > 0,
              text: bar.innerText.replace(/\\s+/g, ' ').trim(),
              stars: stars.map((star) => ({ href: star.href, target: star.target, rel: star.rel, label: star.getAttribute('aria-label'), fill: getComputedStyle(star.querySelector('svg')).fill })),
              lastInPage: bar.previousElementSibling?.tagName === 'FOOTER' && bar.nextElementSibling?.tagName === 'SCRIPT',
              height: Math.round(box.height),
              width: Math.round(box.width),
              overflowing: bar.scrollWidth > bar.clientWidth || document.body.scrollWidth > 300 || !inside,
              oneLine: new Set([...bar.children].map((el) => Math.round(el.getBoundingClientRect().top + el.getBoundingClientRect().height / 2))).size === 1,
              starBoxes: stars.map((star) => { const r = star.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; }),
              dismissBox: { x: dismiss.left + dismiss.width / 2, y: dismiss.top + dismiss.height / 2 },
              state: document.body.dataset.state,
            };
          })()`,
        ),
    };
  };

  // A fresh profile: nothing counted, nothing shown.
  let panel = await openPanel();
  check('a fresh profile has counted nothing, and the panel shows no nudge', (await runs()) === 0 && (await panel.read()).shown === false);

  // Four steps, and a list of tabs and a diagnostics call, which are not steps an agent finished.
  const opened = await call('browser_open_tab', { url: `${origin}/one` });
  const tabId = Number(/^Tab (\d+):/.exec(opened.text)?.[1]);
  for (let i = 0; i < 3; i++) await call('browser_snapshot', { tabId });
  await call('browser_list_tabs');
  check('four steps are counted, the list of tabs is not', (await until(async () => (await runs()) === 4)) === true, String(await runs()));
  await sleep(1800);
  check('and the panel still shows no nudge', (await panel.read()).shown === false);

  // The fifth.
  await call('browser_snapshot', { tabId });
  check('the fifth is counted', (await until(async () => (await runs()) === 5)) === true, String(await runs()));
  const shown = await until(async () => (await panel.read()).shown && (await panel.read()));
  check('the panel shows the question, five stars and a ×', shown && shown.text === 'Enjoying Tabhand? ×' && shown.stars.length === 5, JSON.stringify(shown));
  check('every star links to the reviews page, in a new tab', shown && shown.stars.every((star) => star.href === REVIEWS && star.target === '_blank' && star.rel === 'noopener'), JSON.stringify(shown?.stars));
  check('the stars are labelled 1 to 5', shown && shown.stars.every((star, i) => star.label === `Rate Tabhand ${i + 1} star${i ? 's' : ''}`), JSON.stringify(shown?.stars.map((star) => star.label)));
  check('every star starts as a clean outline', shown && shown.stars.every((star) => star.fill === 'none'), JSON.stringify(shown?.stars.map((star) => star.fill)));
  check('it is the last thing on the page, on one line at 300 px, with nothing cut off', shown && shown.lastInPage && shown.width === 300 && shown.height < 40 && shown.oneLine && !shown.overflowing, JSON.stringify({ ...shown, stars: undefined, starBoxes: undefined }));
  check('and the rest of the panel is as it was', shown && shown.state === 'working', shown?.state);

  // At twice the pixel density, whatever screen the test runs on.
  const clip = await evaluate(panel.session, `(() => { const box = document.body.getBoundingClientRect(); return { x: 0, y: 0, width: Math.ceil(box.width), height: Math.ceil(box.height) }; })()`);
  await devtools.send('Emulation.setDeviceMetricsOverride', { width: clip.width, height: clip.height, deviceScaleFactor: 2, mobile: false }, panel.session);
  const png = await devtools.send('Page.captureScreenshot', { format: 'png', clip: { ...clip, scale: 1 } }, panel.session);
  await devtools.send('Emulation.clearDeviceMetricsOverride', {}, panel.session);
  fs.mkdirSync(shots, { recursive: true });
  const shot = path.join(shots, 'tabhand-v0191-panel.png');
  fs.writeFileSync(shot, Buffer.from(png.data, 'base64'));
  check('the panel screenshot is saved', fs.statSync(shot).size > 5000, shot);

  // Nothing blocks the agent or the panel while it shows.
  const after = await call('browser_snapshot', { tabId });
  check("the agent's steps carry on", !after.error && /Hello from \/one/.test(after.text));

  // Pointing at star k fills stars 1 to k and leaves the rest as outlines.
  const fills = () => evaluate(panel.session, `[...document.querySelectorAll('#review .star svg')].map((svg) => getComputedStyle(svg).fill !== 'none')`);
  const pointAt = async (box) => devtools.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y }, panel.session);
  await pointAt(shown.starBoxes[2]);
  check('pointing at the third star fills stars 1 to 3', (await until(async () => JSON.stringify(await fills()) === '[true,true,true,false,false]')) === true, JSON.stringify(await fills()));
  await pointAt(shown.starBoxes[4]);
  check('pointing at the fifth fills all five', (await until(async () => JSON.stringify(await fills()) === '[true,true,true,true,true]')) === true, JSON.stringify(await fills()));
  await pointAt(shown.dismissBox);
  check('and moving off the stars empties them again', (await until(async () => JSON.stringify(await fills()) === '[false,false,false,false,false]')) === true, JSON.stringify(await fills()));

  // A star ends it too: the panel has done its asking once the reviews page is open.
  await evaluate(panel.session, `for (const star of document.querySelectorAll('#review .star')) star.addEventListener('click', (event) => event.preventDefault(), true); document.querySelectorAll('#review .star')[2].click(); true`);
  check('pressing a star dismisses it for good', (await until(async () => (await stored())[DISMISSED_KEY] === true)) === true && (await panel.read()).shown === false);
  await evaluate(sw, `chrome.storage.local.remove('${DISMISSED_KEY}')`);

  // ×
  await until(async () => (await panel.read()).shown);
  await evaluate(panel.session, `document.getElementById('review-dismiss').click(); true`);
  check('the × hides it at once', (await until(async () => !(await panel.read()).shown)) === true);
  check('and stores that it was dismissed', (await stored())[DISMISSED_KEY] === true);
  await devtools.send('Target.closeTarget', { targetId: panel.targetId });
  panel = await openPanel();
  await sleep(1800);
  check('a panel opened later does not bring it back', (await panel.read()).shown === false);
  for (let i = 0; i < 3; i++) await call('browser_snapshot', { tabId });
  await sleep(1800);
  check('nor do more steps', (await panel.read()).shown === false && (await stored())[DISMISSED_KEY] === true);
} catch (error) {
  check('runs without throwing', false, error.stack);
} finally {
  await client.close().catch(() => {});
  devtools?.close();
  server.closeAllConnections?.();
  server.close();
  await browser.close();
}

const failed = results.filter((ok) => !ok).length;
console.log(failed ? `${failed} check(s) failed` : 'All checks passed');
process.exit(failed ? 1 : 0);
