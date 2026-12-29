// GitHub issue #4: the extension updates itself from the Chrome Web Store, while the npm side (the
// MCP server and the helper) only changes with `npx tabhand@latest update`. A server from 0.11 ran
// against an extension from 0.15 for three weeks and said nothing while 105 of 110 tabs timed out.
//
// Part A is the extension catching an old helper: the panel says so, the toolbar badge shows "!",
// and an agent hears it once. Part B is the MCP server catching a newer extension: in its first
// result, in browser_list_profiles and in `tabhand status`. Part C is each Chrome profile's Tabhand
// version and which profile runs the bridge.
//
//   node test/version-drift.mjs

import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { browserDevTools, launchTestBrowser, sleep } from './harness.mjs';
import { readMessages, writeMessage } from '../src/native-messaging.mjs';
import { STORE_EXTENSION_ID, socketPathFor } from '../src/paths.mjs';
import { VERSION } from '../src/version.mjs';
import { compareVersions, helperOutdated, oldHelperNote } from '../extension/versions.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// The id the manifest's key pins for the copy loaded by hand.
const EXTENSION_ID = 'hbfnkakpdogiidhdmhhcifeegekkoaep';
const NEWER = '9.0.0';
const OLDER = '0.9.0';
const drift = (extension) => `Chrome has Tabhand ${extension} and this MCP server is ${VERSION}. Ask the user to run npx tabhand@latest update and restart the agent.`;

const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};

async function until(test, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await test()) return true;
    await sleep(50);
  }
  return false;
}

/** An agent talking to the bridge in a data folder, by this test's own MCP server. */
async function agent(label, dataDir) {
  const env = { ...process.env, ...(dataDir ? { TABHAND_DATA_DIR: dataDir } : {}) };
  delete env.TABHAND_HELPER_VERSION;
  const client = new Client({ name: 'tabhand-version-drift', version: '0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'bin/tabhand.mjs'), 'mcp', '--label', label], env }));
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    return { error: Boolean(result.isError), text: result.content.map((c) => c.text ?? '').join('\n') };
  };
  return { client, call };
}

/** A Chrome profile: a real host process with a fake extension on the other end of its pipe. */
function fakeProfile({ name, id, version, firstTab, dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabhand-drift-')) }) {
  const env = { ...process.env, TABHAND_DATA_DIR: dataDir, TABHAND_HOME: dataDir, TABHAND_SESSION_GRACE_MS: '400', TABHAND_RECONNECT_GRACE_MS: '400' };
  delete env.TABHAND_HELPER_VERSION;
  const host = spawn(process.execPath, [path.join(root, 'bin/tabhand.mjs'), 'host', `chrome-extension://${'a'.repeat(32)}/`], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  const p = { dataDir, host, state: null, nextTab: firstTab, tabs: new Map() };
  readMessages(host.stdout, (message) => {
    if (message.type === 'standby' || message.type === 'active') p.state = message.type;
    if (message.type !== 'request') return;
    let reply;
    if (message.cmd === 'open_tab') {
      const tabId = p.nextTab++;
      p.tabs.set(message.sessionId, [...(p.tabs.get(message.sessionId) ?? []), tabId]);
      reply = { ok: true, result: { tabId, title: `Opened in ${name}`, url: message.params.url } };
    } else if (message.cmd === 'snapshot' || message.cmd === 'navigate') {
      reply = { ok: true, result: { tabId: message.params.tabId, title: `Page in ${name}`, url: message.params.url ?? 'https://example.com/', ...(message.cmd === 'snapshot' ? { snapshot: `- heading "${name}"` } : {}) } };
    } else if (message.cmd === 'list_tabs') {
      reply = { ok: true, result: { tabs: (p.tabs.get(message.sessionId) ?? []).map((tabId) => ({ tabId, title: `Page in ${name}`, url: 'https://example.com/' })) } };
    } else {
      reply = { ok: false, error: `Unknown command: ${message.cmd}` };
    }
    writeMessage(host.stdin, { type: 'response', id: message.id, ...reply });
  });
  writeMessage(host.stdin, { type: 'hello', version, profile: { id, name } });
  return p;
}

/** A DevTools protocol connection, with evaluate for a target and the badge the toolbar shows. */
async function testBrowser(profile) {
  const cdp = await browserDevTools(profile);
  const evaluate = async (sessionId, expression) => {
    const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  const attachTo = async (target) => (await cdp.send('Target.attachToTarget', { targetId: target, flatten: true })).sessionId;
  const { targetInfos } = await cdp.send('Target.getTargets');
  const worker = targetInfos.find((target) => target.type === 'service_worker' && target.url.startsWith(`chrome-extension://${EXTENSION_ID}/`));
  const serviceWorker = worker ? await attachTo(worker.targetId) : null;
  return {
    cdp,
    evaluate,
    /** What the toolbar badge shows, read from the extension itself. */
    badge: () => (serviceWorker ? evaluate(serviceWorker, 'chrome.action.getBadgeText({})') : Promise.resolve('(no service worker)')),
    tooltip: () => (serviceWorker ? evaluate(serviceWorker, 'chrome.action.getTitle({})') : Promise.resolve('(no service worker)')),
    /** The panel, opened as the user's toolbar icon opens it. */
    async panel() {
      const { targetId } = await cdp.send('Target.createTarget', { url: `chrome-extension://${EXTENSION_ID}/panel.html`, background: true });
      const page = await attachTo(targetId);
      const read = () =>
        evaluate(
          page,
          `({ state: document.body.dataset.state, headline: document.getElementById('headline').textContent, lede: document.getElementById('lede').textContent, command: document.getElementById('command-text').textContent, commandShown: !document.getElementById('command').hidden, toggle: document.getElementById('toggle').textContent, toggleShown: !document.getElementById('toggle').hidden })`,
        );
      return {
        read,
        click: (id) => evaluate(page, `document.getElementById(${JSON.stringify(id)}).click(); true`),
        async shows(state) {
          let seen = {};
          for (let i = 0; i < 60; i++) {
            seen = await read().catch(() => ({}));
            if (seen.state === state) break;
            await sleep(150);
          }
          return seen;
        },
      };
    },
  };
}

// ---------------------------------------------------------------- versions compare as numbers
check('0.9.0 is older than 0.15.0, though it sorts first as text', compareVersions(OLDER, '0.15.0') === -1);
check('and 0.15.0 is newer than 0.9.0', compareVersions('0.15.0', OLDER) === 1);
check('the same version compares equal', compareVersions('0.15.0', '0.15.0') === 0);
check('a missing part counts as 0', compareVersions('0.15', '0.15.0') === 0);
check('a helper that never said its version is old', helperOutdated('', '0.15.0'));
check('an older helper is old', helperOutdated(OLDER, '0.15.0'));
check('a matching helper is not', !helperOutdated('0.15.0', '0.15.0'));
check('a newer helper is not', !helperOutdated('0.16.0', '0.15.0'));
check('a helper that has not connected yet is not old', !helperOutdated(null, '0.15.0'));
check('the note names the extension and the command', oldHelperNote(VERSION).includes(`(${VERSION})`) && oldHelperNote(VERSION).includes('npx tabhand@latest update'));

const procs = [];
const temps = [];
let httpServer = null;
let launched = null;
let browserCdp = null;
let panelAgent = null;
try {
  // ---------------------------------------------------------------- B: Chrome newer than the server
  const newer = fakeProfile({ name: 'Work', id: 'aaaa1111', version: NEWER, firstTab: 100 });
  procs.push(newer.host);
  temps.push(newer.dataDir);
  check('the profile with the newer extension runs the bridge', await until(() => newer.state === 'active'));
  const one = await agent('One', newer.dataDir);
  let r = await one.call('browser_open_tab', { url: 'https://example.com/' });
  check("the session's first result starts with the versions", !r.error && r.text.startsWith(`${drift(NEWER)}\n`), r.text.split('\n')[0]);
  const tabId = Number(/Tab (\d+):/.exec(r.text)?.[1]);
  r = await one.call('browser_snapshot', { tabId });
  check('and later results leave it out', !r.error && !r.text.includes(drift(NEWER)), r.text.split('\n')[0]);
  r = await one.call('browser_list_profiles');
  check('every browser_list_profiles starts with it too', !r.error && r.text.startsWith(`${drift(NEWER)}\n`), r.text.split('\n')[0]);
  check('and it names the version each profile runs, and which runs the bridge', /"Work"[^\n]*Tabhand 9\.0\.0[^\n]*runs the bridge/.test(r.text), r.text);
  await one.client.close();

  // ---------------------------------------------------------------- C: matched versions, two profiles
  const sharedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabhand-drift-profiles-'));
  temps.push(sharedDir);
  const work = fakeProfile({ name: 'Work', id: 'aaaa1111', version: VERSION, firstTab: 100, dataDir: sharedDir });
  procs.push(work.host);
  check('a matched setup runs the bridge', await until(() => work.state === 'active'));
  const home = fakeProfile({ name: 'Personal', id: 'bbbb2222', version: OLDER, firstTab: 200, dataDir: sharedDir });
  procs.push(home.host);
  check('the second profile stands by', await until(() => home.state === 'standby'));
  await sleep(300);
  const two = await agent('Two', work.dataDir);
  r = await two.call('browser_open_tab', { url: 'https://example.com/' });
  check('matched versions carry no warning', !r.error && !r.text.includes('Chrome has Tabhand'), r.text.split('\n')[0]);
  r = await two.call('browser_list_profiles');
  check('and browser_list_profiles carries none either', !r.error && !r.text.includes('Chrome has Tabhand'), r.text);
  check('each profile shows the Tabhand version its extension runs', new RegExp(`"Work"[^\\n]*Tabhand ${VERSION.replaceAll('.', '\\.')}`).test(r.text) && /"Personal"[^\n]*Tabhand 0\.9\.0/.test(r.text), r.text);
  check('and which one runs the bridge', /"Work"[^\n]*runs the bridge/.test(r.text) && !/"Personal"[^\n]*runs the bridge/.test(r.text), r.text);
  await two.client.close();

  // ---------------------------------------------------------------- B: tabhand status says the same
  const statusDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabhand-drift-status-'));
  temps.push(statusDir);
  fs.writeFileSync(path.join(statusDir, 'token'), 'test-token');
  let extensionVersion = NEWER;
  const fakeBridge = net.createServer((socket) => {
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (data) => {
      buffer += data;
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const message = JSON.parse(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
        const reply =
          message.type === 'hello'
            ? { type: 'welcome', version: VERSION, profiles: true, sessionId: message.sessionId }
            : message.type === 'request' && message.cmd === 'diagnostics'
              ? { type: 'response', id: message.id, ok: true, result: { version: extensionVersion, bridge: { version: VERSION, extensionId: STORE_EXTENSION_ID, profile: { id: 'aaaa1111', name: 'Work' }, others: [] } } }
              : null;
        if (reply) socket.write(JSON.stringify(reply) + '\n');
      }
    });
  });
  await new Promise((done) => fakeBridge.listen(socketPathFor(statusDir), done));
  const statusHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tabhand-drift-home-'));
  temps.push(statusHome);
  const status = async () => {
    // As a child of its own, with this process free to answer the fake bridge.
    const { stdout } = await promisify(execFile)(process.execPath, [path.join(root, 'bin/tabhand.mjs'), 'status'], {
      env: { ...process.env, HOME: statusHome, TABHAND_NO_HARNESS_CLIS: '1', TABHAND_HOME: path.join(statusHome, '.tabhand'), TABHAND_DATA_DIR: statusDir, XDG_CONFIG_HOME: '' },
      encoding: 'utf8',
      timeout: 30_000,
    });
    return stdout;
  };
  const driftStatus = `Chrome has Tabhand ${NEWER} and this MCP server is ${VERSION}. Run \`npx tabhand@latest update\` in a terminal, then restart your agents.`;
  let said = await status();
  check('tabhand status says the versions too', said.includes(driftStatus), said.split('\n').find((line) => line.includes('Chrome has Tabhand')) ?? '(none)');
  extensionVersion = VERSION;
  said = await status();
  check('and says nothing when they match', !said.includes('Chrome has Tabhand'), said.split('\n').find((line) => line.startsWith('✓ Chrome')) ?? '(none)');
  fakeBridge.close();

  // ---------------------------------------------------------------- A: the extension catches an old helper
  httpServer = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(`<!doctype html><title>Drift ${request.url}</title><h1>Drift ${request.url}</h1>`);
  });
  await new Promise((done) => httpServer.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${httpServer.address().port}`;

  for (const scenario of [
    { name: 'a helper from before it said its version', helper: '', outdated: true },
    { name: 'an older helper', helper: OLDER, outdated: true },
    { name: 'a matching helper', helper: null, outdated: false },
  ]) {
    if (scenario.helper === null) delete process.env.TABHAND_HELPER_VERSION;
    else process.env.TABHAND_HELPER_VERSION = scenario.helper;
    launched = await launchTestBrowser({ args: ['--remote-debugging-port=0'] });
    check(`with ${scenario.name}, the extension connects`, launched.connected);
    browserCdp = await testBrowser(launched.profile);
    const panel = await browserCdp.panel();
    const seen = await panel.shows(scenario.outdated ? 'outdated' : 'ready');
    const state = await panel.read().catch(() => ({}));
    const badge = await browserCdp.badge();
    const tooltip = await browserCdp.tooltip();
    if (scenario.outdated) {
      check(`with ${scenario.name}, the panel says the helper is older`, seen.state === 'outdated' && /Your helper is older/.test(seen.headline) && new RegExp(`older than the extension \\(${VERSION.replaceAll('.', '\\.')}\\)`).test(seen.lede), JSON.stringify(seen));
      check('and offers the update command with a copy button', seen.commandShown && seen.command === 'npx tabhand@latest update', JSON.stringify(seen));
      check('and the badge shows "!"', badge === '!', badge);
      check('and the tooltip says how to update', /npx tabhand@latest update/.test(tooltip), tooltip);
      check('pausing still shows OFF, not "!"', await panel.click('toggle').then(() => until(() => browserCdp.badge().then((text) => text === 'OFF'))), await browserCdp.badge());
      await panel.click('toggle');
      await until(() => browserCdp.badge().then((text) => text === '!'));
    } else {
      check(`with ${scenario.name}, the panel shows no warning`, seen.state === 'ready' && !/older/.test(seen.headline) && seen.commandShown === false, JSON.stringify(seen));
      check('and the badge says nothing', badge === '', badge);
      check('and the tooltip is the usual one', /^Tabhand is on/.test(tooltip), tooltip);
    }

    // The agent hears it once, in the field older servers print (navigate).
    panelAgent = await agent('Panel', process.env.TABHAND_DATA_DIR);
    let opened = await panelAgent.call('browser_open_tab', { url: base });
    const tab = Number(/Tab (\d+):/.exec(opened.text)?.[1]);
    let navigated = await panelAgent.call('browser_navigate', { tabId: tab, url: `${base}/next` });
    const note = oldHelperNote(VERSION);
    if (scenario.outdated) {
      check(`with ${scenario.name}, the agent hears about it once`, !navigated.error && navigated.text.includes(note), navigated.text.split('\n').slice(1, 2)[0]);
      navigated = await panelAgent.call('browser_navigate', { tabId: tab, url: `${base}/again` });
      check('and not again in the same session', !navigated.error && !navigated.text.includes(note), navigated.text.split('\n')[0]);
    } else {
      check(`with ${scenario.name}, the agent hears nothing`, !navigated.error && !navigated.text.includes(note), navigated.text.split('\n')[0]);
    }
    await panelAgent.client.close();
    panelAgent = null;
    browserCdp.cdp.close();
    browserCdp = null;
    await launched.close();
    launched = null;
  }
} catch (error) {
  check('runs without throwing', false, error.stack);
} finally {
  await panelAgent?.client.close().catch(() => {});
  browserCdp?.cdp.close();
  await launched?.close();
  httpServer?.close();
  for (const proc of procs) proc.kill();
  await sleep(500);
  for (const dir of temps) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {}
  }
}
const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
