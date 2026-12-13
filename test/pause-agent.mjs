// TAB-6: pausing one agent from the toolbar panel, in a throwaway Chrome for Testing profile. The
// agent's steps fail with a message of their own (not the whole-profile pause's, which the bridge
// answers by moving work to another Chrome profile), its tabs let go of the debugger and stay off,
// the other agents carry on, the badge counts the paused ones, and the panel lists them apart.
//
//   node test/pause-agent.mjs        (TABHAND_SHOTS=/folder to keep the panel screenshot elsewhere than /tmp)

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { PAUSED } from '../src/host.mjs';
import { browserDevTools, launchTestBrowser, sleep } from './harness.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// The id the manifest's key pins for the copy loaded by hand.
const EXTENSION_ID = 'hbfnkakpdogiidhdmhhcifeegekkoaep';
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

// A page that answers, and /slow, which holds its answer until the test lets it go.
let reachedSlow;
const slowArrived = new Promise((resolve) => (reachedSlow = resolve));
const held = [];
const server = http.createServer((request, response) => {
  if (request.url.startsWith('/slow')) {
    held.push(response);
    reachedSlow();
    return;
  }
  response.writeHead(200, { 'content-type': 'text/html' });
  response.end(`<!doctype html><title>Page ${request.url}</title><h1>Hello from ${request.url}</h1>`);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

// A session whose agent has gone is let go of quickly, to see a paused one end.
process.env.TABHAND_SESSION_GRACE_MS = '400';
process.env.TABHAND_RECONNECT_GRACE_MS = '400';
const browser = await launchTestBrowser({ args: ['--remote-debugging-port=0'] });

async function agent(label) {
  const client = new Client({ name: `tabhand-pause-${label}`, version: '0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'bin/tabhand.mjs'), 'mcp', '--label', label], env: { ...process.env } }));
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    return { error: Boolean(result.isError), text: result.content.map((c) => c.text ?? '').join('\n') };
  };
  const tab = async (url) => Number(/^Tab (\d+):/.exec((await call('browser_open_tab', { url })).text)?.[1]);
  return { client, call, tab };
}

let devtools;
const agents = [];
try {
  if (!browser.connected) throw new Error('The test browser did not connect.');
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
  const panel = await attach((await devtools.send('Target.createTarget', { url: `chrome-extension://${EXTENSION_ID}/panel.html`, background: true })).targetId);
  const inWorker = (expression) => evaluate(sw, expression);
  const badge = () => inWorker('chrome.action.getBadgeText({})');
  const attachedTabs = () => inWorker(`chrome.debugger.getTargets().then((targets) => targets.filter((t) => t.attached && t.tabId).map((t) => t.tabId))`);
  const read = () =>
    evaluate(
      panel,
      `({
        state: document.body.dataset.state,
        headline: document.getElementById('headline').textContent,
        running: [...document.querySelectorAll('#agent-list .agent')].map((row) => row.innerText.replace(/\\s+/g, ' ').trim()),
        paused: [...document.querySelectorAll('#held-list .agent')].map((row) => row.innerText.replace(/\\s+/g, ' ').trim()),
        heldShown: !document.getElementById('held-agents').hidden,
        runningCount: document.getElementById('agents-count').textContent,
        heldCount: document.getElementById('held-count').textContent,
        pills: [...document.querySelectorAll('.mini')].map((pill) => pill.getAttribute('aria-label')),
        toggle: document.getElementById('toggle').textContent,
      })`,
    );
  const press = (label) => evaluate(panel, `(() => { const pill = [...document.querySelectorAll('.mini')].find((b) => b.getAttribute('aria-label') === ${JSON.stringify(label)}); pill?.click(); return Boolean(pill); })()`);
  const seen = (test) => until(async () => test(await read()) && (await read()));

  const alpha = await agent('Alpha');
  const beta = await agent('Beta');
  agents.push(alpha, beta);
  const alphaTab = await alpha.tab(`${origin}/alpha`);
  const betaTab = await beta.tab(`${origin}/beta`);
  check('two agents each have a tab', Number.isInteger(alphaTab) && Number.isInteger(betaTab), `${alphaTab}, ${betaTab}`);
  let panelNow = await seen((p) => p.state === 'working' && p.running.length === 2);
  check('the panel lists both, each with a Pause pill', panelNow && panelNow.pills.join() === 'Pause Alpha,Pause Beta' && !panelNow.heldShown, JSON.stringify(panelNow));
  check('their rows still read name then tabs', panelNow && /^Alpha 1 tab/.test(panelNow.running[0]) && /^Beta 1 tab/.test(panelNow.running[1]), JSON.stringify(panelNow?.running));
  check('the badge is empty and the tooltip plain', (await badge()) === '' && (await inWorker('chrome.action.getTitle({})')) === 'Tabhand is on.');

  // a. A step in flight when the pause comes fails with the pause, not Chrome's "not attached".
  const slow = alpha.call('browser_navigate', { tabId: alphaTab, url: `${origin}/slow` });
  await slowArrived;
  check('the pill is there to press', await press('Pause Alpha'));
  const cut = await slow;
  check('a step cut short by the pause says the agent was paused', cut.error && /The user paused this agent in Tabhand/.test(cut.text), cut.text);
  for (const response of held) response.end();

  // b. The panel, the badge and the agent's own view.
  panelNow = await seen((p) => p.paused.length === 1);
  check('the panel lists Alpha apart, paused, with a Resume pill', panelNow && panelNow.heldShown && /^Alpha 1 tab, paused/.test(panelNow.paused[0]) && panelNow.pills.join() === 'Pause Beta,Resume Alpha', JSON.stringify(panelNow));
  check('Beta keeps the running list and the panel still says agents are working', panelNow.running.length === 1 && /^Beta/.test(panelNow.running[0]) && panelNow.headline === 'Agents are working.', JSON.stringify(panelNow));
  check('the badge counts the paused agents', (await badge()) === '1');
  check('and the tooltip says so', (await inWorker('chrome.action.getTitle({})')) === 'Tabhand is on. One agent is paused.');
  const png = await devtools.send('Page.captureScreenshot', { format: 'png', clip: { ...(await evaluate(panel, `(() => { const box = document.body.getBoundingClientRect(); return { x: 0, y: 0, width: Math.ceil(box.width), height: Math.ceil(box.height) }; })()`)), scale: 2 } }, panel);
  fs.mkdirSync(shots, { recursive: true });
  fs.writeFileSync(path.join(shots, 'tabhand-tab6-panel.png'), Buffer.from(png.data, 'base64'));
  check('the panel screenshot is saved', fs.statSync(path.join(shots, 'tabhand-tab6-panel.png')).size > 5000, path.join(shots, 'tabhand-tab6-panel.png'));

  let r = await alpha.call('browser_snapshot', { tabId: alphaTab });
  check('a paused agent hears who paused it and how to resume', r.error && /^The user paused this agent in Tabhand\. Ask them to open Tabhand's panel in Chrome's toolbar and press Resume next to it\.$/.test(r.text), r.text);
  check("that message is not the whole-profile pause's, which the bridge answers by moving work to another profile", !PAUSED.test(r.text));
  r = await alpha.call('browser_open_tab', { url: `${origin}/more` });
  check('and it cannot open a tab, here or in another profile', r.error && /paused this agent/.test(r.text) && !PAUSED.test(r.text), r.text);
  r = await alpha.call('browser_list_tabs');
  check('it can still list its own tab, and is told why steps fail', !r.error && new RegExp(`Tab ${alphaTab}:`).test(r.text) && /The user paused this agent in Tabhand\. Every step there fails/.test(r.text), r.text);
  r = await alpha.call('browser_list_profiles');
  check("its profile still reads as on, so the bridge keeps its work here", !r.error && /: on, /.test(r.text) && /the user paused you there/.test(r.text) && /Your new tabs open here/.test(r.text), r.text);
  r = await beta.call('browser_snapshot', { tabId: betaTab });
  check('Beta carries on', !r.error && /Hello from \/beta/.test(r.text), r.text);
  r = await beta.call('browser_list_tabs');
  check("Beta's list names only its own tab", !r.error && !new RegExp(`Tab ${alphaTab}:`).test(r.text), r.text);

  // c. Alpha's tab let go of the debugger, and nothing takes it back.
  check("Alpha's tab is not attached", !(await attachedTabs()).includes(alphaTab));
  await sleep(1500);
  check('and stays off after its steps were refused', !(await attachedTabs()).includes(alphaTab));
  check("Beta's tab is attached", (await attachedTabs()).includes(betaTab));
  // Chrome drops the debugger of a tab that lands on one of its own pages (target_closed). On a
  // paused agent's tab that must not be answered by attaching again.
  await inWorker(`globalThis.attaches = 0; const attach = chrome.debugger.attach.bind(chrome.debugger); chrome.debugger.attach = (...args) => { globalThis.attaches++; return attach(...args); }; true`);
  const taken = await inWorker(`chrome.debugger.attach({ tabId: ${alphaTab} }, '1.3').then(() => true).catch((e) => String(e))`);
  check("a debugger is on Alpha's tab, taken by hand", taken === true && (await attachedTabs()).includes(alphaTab), String(taken));
  await inWorker(`globalThis.attaches = 0; chrome.tabs.update(${alphaTab}, { url: 'chrome://version' }).then(() => true)`);
  await sleep(2500);
  check("Chrome dropping that debugger is not answered by attaching again", (await inWorker('globalThis.attaches')) === 0 && !(await attachedTabs()).includes(alphaTab), String(await inWorker('globalThis.attaches')));
  await inWorker(`chrome.tabs.update(${alphaTab}, { url: '${origin}/alpha' }).then(() => true)`);
  await sleep(500);

  // d. The pause of every agent is separate: resuming that leaves Alpha paused.
  await evaluate(panel, `document.getElementById('toggle').click(); true`);
  panelNow = await seen((p) => p.state === 'paused');
  check('pausing every agent turns the whole panel off, with no pills', panelNow && panelNow.toggle === 'Resume' && panelNow.pills.length === 0, JSON.stringify(panelNow));
  check('and the badge says OFF', (await until(async () => (await badge()) === 'OFF')) === true, await badge());
  r = await beta.call('browser_snapshot', { tabId: betaTab });
  check('Beta hears the whole-profile pause, which the bridge reads as one', r.error && PAUSED.test(r.text), r.text);
  await evaluate(panel, `document.getElementById('toggle').click(); true`);
  panelNow = await seen((p) => p.state === 'working');
  check('resuming every agent leaves Alpha paused', panelNow && panelNow.paused.length === 1 && /^Alpha/.test(panelNow.paused[0]), JSON.stringify(panelNow));
  check('and the badge counts it again', (await until(async () => (await badge()) === '1')) === true);

  // e. Resume Alpha: its next step works, the tab is taken back.
  check('the Resume pill is there to press', await press('Resume Alpha'));
  panelNow = await seen((p) => p.paused.length === 0 && p.running.length === 2);
  check('both are in the running list again, and the badge is empty', panelNow && (await until(async () => (await badge()) === '')) === true, JSON.stringify(panelNow));
  r = await alpha.call('browser_navigate', { tabId: alphaTab, url: `${origin}/alpha-again` });
  check("Alpha's next step works", !r.error && /Page \/alpha-again/.test(r.text), r.text);
  check("and its tab is attached again", (await attachedTabs()).includes(alphaTab));

  // f. A paused agent with no tab left stays in the panel, or it could never be resumed.
  const gamma = await agent('Gamma');
  agents.push(gamma);
  const gammaTab = await gamma.tab(`${origin}/gamma`);
  await seen((p) => p.running.length === 3);
  await press('Pause Gamma');
  await seen((p) => p.paused.length === 1);
  await inWorker(`chrome.tabs.remove(${gammaTab}).then(() => true)`);
  panelNow = await seen((p) => p.paused.length === 1 && /^Gamma No tabs, paused/.test(p.paused[0]));
  check('it is listed as having no tabs, paused', Boolean(panelNow), JSON.stringify((await read()).paused));
  check('without a row you can open', await evaluate(panel, `document.querySelector('#held-list .agent .open').disabled`));
  check('the badge still counts it', (await badge()) === '1');
  await press('Resume Gamma');
  r = await gamma.call('browser_open_tab', { url: `${origin}/gamma2` });
  check('Resume lets it open a tab', !r.error && /^Tab \d+:/.test(r.text), r.text);

  // g. Every agent paused one by one: the panel says they are on hold.
  for (const [name, left] of [['Alpha', 2], ['Beta', 1], ['Gamma', 0]]) {
    await press(`Pause ${name}`);
    await seen((p) => p.running.length === left);
  }
  panelNow = await seen((p) => p.state === 'held');
  check('the panel says agents are on hold, with the pause-everyone button still there', panelNow && panelNow.headline === 'Agents are on hold.' && panelNow.heldShown && panelNow.running.length === 0 && panelNow.toggle === 'Pause every agent', JSON.stringify(panelNow));
  check('and the badge counts three', (await until(async () => (await badge()) === '3')) === true, await badge());

  // h. A paused agent that goes away takes its pause with it.
  await beta.client.close();
  agents.splice(agents.indexOf(beta), 1);
  const ended = await until(async () => !(await read()).paused.some((row) => /^Beta/.test(row)), 15000);
  check('a paused agent that ends leaves the panel', ended);
  check('and the badge drops it', (await until(async () => (await badge()) === '2', 15000)) === true, await badge());
} catch (error) {
  check('runs without throwing', false, error.stack);
} finally {
  for (const each of agents) await each.client.close().catch(() => {});
  devtools?.close();
  server.closeAllConnections?.();
  server.close();
  await browser.close();
}

const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
