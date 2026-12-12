// TAB-71, GitHub #5: tabs from before a reconnect were unreachable. An agent's app restarts
// Tabhand's MCP server mid-task, and the app process changed, so the session key (conversation id,
// or app process + folder + name) missed and the tabs were left in Chrome with no owner.
//
// Now a session keeps its tabs for 48 hours, and any new session sees and takes over the tabs an
// earlier Tabhand session left open (TAB-95): whatever agent or folder it was, as long as that
// session's agent is gone. The first session to act on one takes it, into its own tab group, and no
// other session can see or use it after. Never a tab of a session whose agent is still connected,
// or the user's own tabs and tab groups. Refusals say why.
//
// Part 1 runs a real native host against a fake extension (no Chrome) to show a Claude conversation
// keeps its tabs past the old 10-minute limit. Part 2 uses a throwaway Chrome for Testing to prove
// the extension's side: the list marker, adoption, closing, and each refusal.
//
//   node test/reclaim-tabs.mjs

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { launchTestBrowser, browserDevTools, sleep } from './harness.mjs';
import { readMessages, writeMessage } from '../src/native-messaging.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bin = path.join(root, 'bin/tabhand.mjs');
// The agents here are this test's own, not part of a conversation that may be running the test.
delete process.env.CLAUDE_CODE_SESSION_ID;
delete process.env.TABHAND_RECONNECT_GRACE_MS;
// The default, with no env var: the promise the product decision makes.
const { RECONNECT_GRACE_MS: DEFAULT_GRACE_MS } = await import('../src/timeouts.mjs');
const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};

async function until(test, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await test()) return true;
    await sleep(50);
  }
  return false;
}

// ---------------------------------------------------------------- part 1: the 48-hour wait
// A real host, with a fake extension on the other end. Its grace is shortened: 5 s stands in for
// 48 h, and the 2 s the agent is away stand in for far more than the old 10 minutes (about 19 h of
// the real grace). A conversation that comes back inside that is still its own.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabhand-reclaim-host-'));
const fakeEnv = { ...process.env, TABHAND_DATA_DIR: dataDir, TABHAND_HOME: dataDir, TABHAND_SESSION_GRACE_MS: '200', TABHAND_RECONNECT_GRACE_MS: '5000' };
const extension = { active: false, away: [], back: [], ended: [], tabs: new Map(), requests: [], nextTab: 100 };
const host = spawn(process.execPath, [bin, 'host', `chrome-extension://${'a'.repeat(32)}/`], { env: fakeEnv, stdio: ['pipe', 'pipe', 'inherit'] });
readMessages(host.stdout, (message) => {
  if (message.type === 'active') extension.active = true;
  if (message.type === 'session-away') extension.away.push(message.sessionId);
  if (message.type === 'session-back') extension.back.push(message.sessionId);
  if (message.type === 'session-ended') extension.ended.push(message.sessionId);
  if (message.type !== 'request') return;
  const tabs = extension.tabs.get(message.sessionId) ?? [];
  let reply;
  if (message.cmd === 'open_tab') {
    const tabId = extension.nextTab++;
    extension.tabs.set(message.sessionId, [...tabs, tabId]);
    reply = { ok: true, result: { tabId, title: 'Page', url: message.params.url } };
  } else if (message.cmd === 'list_tabs') {
    reply = { ok: true, result: { tabs: tabs.map((tabId) => ({ tabId, title: 'Page', url: 'https://example.com/' })), left: [] } };
  } else if (message.cmd === 'snapshot') {
    reply = tabs.includes(message.params.tabId)
      ? { ok: true, result: { tabId: message.params.tabId, title: 'Page', url: 'https://example.com/', snapshot: '- heading "Page"' } }
      : { ok: false, error: "That tab belongs to another agent's session.", refusal: { tabId: message.params.tabId, kind: 'session', sessionId: 'someone-else', label: 'Other', cwd: '/elsewhere' } };
  } else {
    reply = { ok: false, error: `Unknown command: ${message.cmd}` };
  }
  extension.requests.push({ sessionId: message.sessionId, cmd: message.cmd });
  writeMessage(host.stdin, { type: 'response', id: message.id, ...reply });
});
writeMessage(host.stdin, { type: 'hello', version: '0.15.0', profile: { id: 'aaaa1111', name: 'Work' } });

/** An MCP server, run by this test (its "app") or by another app process, in a conversation if given. */
const otherApp = `
  const server = require('node:child_process').spawn(process.execPath, process.argv.slice(1), { stdio: 'inherit' });
  process.on('SIGTERM', () => { server.kill(); process.exit(0); });
  server.on('exit', (code) => process.exit(code ?? 0));`;

async function agent({ label, cwd, conversation, app = false, env = process.env } = {}) {
  const args = app ? ['-e', otherApp, bin, 'mcp', '--label', label] : [bin, 'mcp', '--label', label];
  const client = new Client({ name: 'tabhand-reclaim-tabs', version: '0' });
  const childEnv = conversation ? { ...env, CLAUDE_CODE_SESSION_ID: conversation } : env;
  await client.connect(new StdioClientTransport({ command: process.execPath, args, env: childEnv, cwd }));
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    return { error: Boolean(result.isError), text: result.content.map((c) => c.text ?? '').join('\n') };
  };
  return { client, call };
}
const tabIdOf = (text) => Number(/^Tab (\d+):/m.exec(text)?.[1]);

let browser = null;
let devtools = null;
let server = null;
let folderA = null;
let folderB = null;
let folderC = null;
try {
  check('the host runs the bridge', await until(() => extension.active));
  check('the default grace is 48 hours, well past the old 10 minutes', DEFAULT_GRACE_MS === 48 * 60 * 60_000 && DEFAULT_GRACE_MS > 10 * 60_000, `${DEFAULT_GRACE_MS} ms`);

  const first = await agent({ label: 'Claude', conversation: 'conversation-aaaa1111', env: fakeEnv });
  const opened = await first.call('browser_open_tab', { url: 'https://example.com/' });
  const claudeTab = tabIdOf(opened.text);
  const claudeSession = extension.requests.find((request) => request.cmd === 'open_tab').sessionId;
  await first.client.close();
  await until(() => extension.away.includes(claudeSession));
  await sleep(2000);
  check('the extension is told the session\'s agent went away', extension.away.includes(claudeSession), `away: ${extension.away.length}`);
  check('after more than the old 10 minutes (scaled) the session has not ended', !extension.ended.includes(claudeSession), `ended: ${extension.ended.length}`);

  const resumed = await agent({ label: 'Claude', conversation: 'conversation-aaaa1111', env: fakeEnv });
  const listed = await resumed.call('browser_list_tabs');
  const resumedRequest = extension.requests.filter((request) => request.cmd === 'list_tabs').at(-1);
  check('the resumed conversation gets the same session back', resumedRequest?.sessionId === claudeSession, `${resumedRequest?.sessionId} vs ${claudeSession}`);
  check('and its tab within 48 hours', listed.text.includes(`Tab ${claudeTab}:`), listed.text);
  const read = await resumed.call('browser_snapshot', { tabId: claudeTab });
  check('and can read it', !read.error && /heading "Page"/.test(read.text), read.text);
  check('the extension was told the session is back', extension.back.includes(claudeSession), `back: ${extension.back.length}`);
  await resumed.client.close();
  check('after the grace ends, the session ends too', await until(() => extension.ended.includes(claudeSession), 7000), `ended: ${extension.ended.length}`);

  // ---------------------------------------------------------------- part 2: taking back tabs
  server = http.createServer((request, response) => {
    const name = request.url.split('/')[1] || 'page';
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(`<!doctype html><title>Page ${name}</title><h1>Page ${name}</h1>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  browser = await launchTestBrowser({ args: ['--remote-debugging-port=0'] });
  if (!browser.connected) throw new Error('The test browser did not connect.');
  devtools = await browserDevTools(browser.profile);
  /** Runs an expression in the extension's service worker. */
  async function inExtension(expression) {
    for (let i = 0; i < 50; i++) {
      const { targetInfos } = await devtools.send('Target.getTargets');
      const worker = targetInfos.find((target) => target.type === 'service_worker' && target.url.endsWith('/background.js'));
      if (worker) {
        const { sessionId } = await devtools.send('Target.attachToTarget', { targetId: worker.targetId, flatten: true });
        try {
          const { result, exceptionDetails } = await devtools.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
          if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
          return result.value;
        } finally {
          await devtools.send('Target.detachFromTarget', { sessionId }).catch(() => {});
        }
      }
      await sleep(100);
    }
    throw new Error('No extension service worker');
  }
  const leftover = '(left open by an earlier Tabhand session; you can use or close it)';
  folderA = fs.mkdtempSync(path.join(os.tmpdir(), 'tabhand-folder-a-'));
  folderB = fs.mkdtempSync(path.join(os.tmpdir(), 'tabhand-folder-b-'));
  folderC = fs.mkdtempSync(path.join(os.tmpdir(), 'tabhand-folder-c-'));

  // OpenCode: no conversation id, and a new app process each time, so the reclaim key misses.
  const a1 = await agent({ label: 'OpenCode', cwd: folderA, app: true });
  const a1Open = await a1.call('browser_open_tab', { url: `${base}/one` });
  const firstLeft = tabIdOf(a1Open.text);
  await a1.client.close();
  await sleep(400);

  const a2 = await agent({ label: 'OpenCode', cwd: folderA, app: true });
  let list = await a2.call('browser_list_tabs');
  check('a restarted agent in the same folder sees its old tab, marked', list.text.includes(`Tab ${firstLeft}:`) && list.text.includes(leftover), list.text);
  const oldGroup = await inExtension(`chrome.tabs.get(${firstLeft}).then((tab) => tab.groupId)`);
  const used = await a2.call('browser_snapshot', { tabId: firstLeft });
  check('and can use it', !used.error && /Page one/.test(used.text), used.text);
  const newGroup = await inExtension(`chrome.tabs.get(${firstLeft}).then((tab) => tab.groupId)`);
  const newTitle = await inExtension(`chrome.tabGroups.get(${newGroup}).then((group) => group.title)`);
  check("and the tab moves into the caller's own group", newGroup !== oldGroup && newGroup !== -1 && newTitle === 'OpenCode', `group ${oldGroup} -> ${newGroup} "${newTitle}"`);
  list = await a2.call('browser_list_tabs');
  check('once used, the tab is simply its own', list.text.includes(`Tab ${firstLeft}:`) && !list.text.includes(leftover), list.text);
  const secondOpen = await a2.call('browser_open_tab', { url: `${base}/two` });
  const secondLeft = tabIdOf(secondOpen.text);
  const closed = await a2.call('browser_close_tab', { tabId: firstLeft });
  check('it can close an old tab too', !closed.error && closed.text.includes(`Closed tab ${firstLeft}.`), closed.text);
  await a2.client.close();
  await sleep(400);

  // A different agent in a different folder sees the tab the ended session left, and two sessions
  // that both see it can't both take it: the first to act on it does, and it is gone for the other.
  let refused;
  const claude = await agent({ label: 'Claude', cwd: folderB, app: true });
  const codex = await agent({ label: 'Codex', cwd: folderC, app: true });
  list = await claude.call('browser_list_tabs');
  check('another agent in another folder is offered the ended session\'s tab, marked', list.text.includes(`Tab ${secondLeft}:`) && list.text.includes(leftover), list.text);
  list = await codex.call('browser_list_tabs');
  check('and so is a third agent, before anyone has taken it', list.text.includes(`Tab ${secondLeft}:`) && list.text.includes(leftover), list.text);
  const secondGroupBefore = await inExtension(`chrome.tabs.get(${secondLeft}).then((tab) => tab.groupId)`);
  const taken = await claude.call('browser_snapshot', { tabId: secondLeft });
  check('the first one to act on it can read it', !taken.error && /Page two/.test(taken.text), taken.text);
  const takenGroup = await inExtension(`chrome.tabs.get(${secondLeft}).then((tab) => tab.groupId)`);
  const takenTitle = await inExtension(`chrome.tabGroups.get(${takenGroup}).then((group) => group.title)`);
  check("and the tab moves into that agent's own group", takenGroup !== secondGroupBefore && takenTitle === 'Claude', `group ${secondGroupBefore} -> ${takenGroup} "${takenTitle}"`);
  list = await claude.call('browser_list_tabs');
  check('it is now simply that session\'s own', list.text.includes(`Tab ${secondLeft}:`) && !list.text.includes(leftover), list.text);
  list = await codex.call('browser_list_tabs');
  check('the other session no longer sees it', !list.text.includes(`Tab ${secondLeft}:`), list.text);
  for (const [what, call] of [
    ['read', () => codex.call('browser_snapshot', { tabId: secondLeft })],
    ['navigate', () => codex.call('browser_navigate', { tabId: secondLeft, url: `${base}/stolen` })],
    ['close', () => codex.call('browser_close_tab', { tabId: secondLeft })],
  ]) {
    refused = await call();
    check(`and cannot ${what} it: it belongs to another agent's session`, refused.error && refused.text === "That tab belongs to another agent's session.", refused.text);
  }
  check('so the tab is still there, on the page it was on', (await inExtension(`chrome.tabs.get(${secondLeft}).then((tab) => tab.url)`)) === `${base}/two`);
  await codex.client.close();

  // When that session ends too, its tab is offered again, to an agent with another name and folder.
  await claude.client.close();
  await sleep(400);
  const drifter = await agent({ label: 'Cursor', cwd: folderA, app: true });
  list = await drifter.call('browser_list_tabs');
  check('a tab passed on once is offered again when its new session ends', list.text.includes(`Tab ${secondLeft}:`) && list.text.includes(leftover), list.text);
  const moved = await drifter.call('browser_navigate', { tabId: secondLeft, url: `${base}/three` });
  check('and can be navigated by the next agent', !moved.error && /Page three/.test(moved.text), moved.text);
  check('and closed', !(await drifter.call('browser_close_tab', { tabId: secondLeft })).error);
  await drifter.client.close();

  // A tab of a session whose agent is still connected is never taken over, by the same agent in the
  // same folder or by a different one.
  const live = await agent({ label: 'OpenCode', cwd: folderC, app: true });
  const liveOpen = await live.call('browser_open_tab', { url: `${base}/live` });
  const liveTab = tabIdOf(liveOpen.text);
  const liveGroup = await inExtension(`chrome.tabs.get(${liveTab}).then((tab) => tab.groupId)`);
  for (const [who, label, cwd] of [['the same agent in the same folder', 'OpenCode', folderC], ['another agent in another folder', 'Claude', folderB]]) {
    const intruder = await agent({ label, cwd, app: true });
    list = await intruder.call('browser_list_tabs');
    check(`a connected agent's tab is not offered to ${who}`, !list.text.includes(`Tab ${liveTab}:`), list.text);
    for (const [what, call] of [
      ['read', () => intruder.call('browser_snapshot', { tabId: liveTab })],
      ['navigate', () => intruder.call('browser_navigate', { tabId: liveTab, url: `${base}/stolen` })],
      ['close', () => intruder.call('browser_close_tab', { tabId: liveTab })],
    ]) {
      refused = await call();
      check(`and ${who} cannot ${what} it`, refused.error && refused.text === "That tab belongs to another agent's session.", refused.text);
    }
    await intruder.client.close();
  }
  check('so the connected agent keeps the tab, in its group, on its page', (await inExtension(`chrome.tabs.get(${liveTab}).then((tab) => tab.groupId + ' ' + tab.url)`)) === `${liveGroup} ${base}/live`);
  list = await live.call('browser_snapshot', { tabId: liveTab });
  check('and still reads it', !list.error && /Page live/.test(list.text), list.text);
  await live.client.close();

  // The user's own tabs, in a group of their own or not, are never candidates.
  const { targetId } = await devtools.send('Target.createTarget', { url: `${base}/yours`, background: true });
  const { targetId: groupedTargetId } = await devtools.send('Target.createTarget', { url: `${base}/yours-grouped`, background: true });
  await sleep(500);
  const tabOfTarget = (id) => inExtension(`chrome.debugger.getTargets().then((targets) => targets.find((target) => target.id === ${JSON.stringify(id)})?.tabId)`);
  const yours = await tabOfTarget(targetId);
  const yoursGrouped = await tabOfTarget(groupedTargetId);
  const yourGroup = await inExtension(`chrome.tabs.group({ tabIds: [${yoursGrouped}] }).then(async (groupId) => { await chrome.tabGroups.update(groupId, { title: 'Mine' }); return groupId; })`);
  const someone = await agent({ label: 'OpenCode', cwd: folderA, app: true });
  list = await someone.call('browser_list_tabs');
  check("the user's tabs, grouped or not, are not listed", !list.text.includes(`Tab ${yours}:`) && !list.text.includes(`Tab ${yoursGrouped}:`), list.text);
  refused = await someone.call('browser_snapshot', { tabId: yours });
  check("a user's tab says it is the user's", refused.error && refused.text === "That tab is the user's, not one of this session's.", refused.text);
  refused = await someone.call('browser_snapshot', { tabId: yoursGrouped });
  check("so does a tab in the user's own tab group", refused.error && refused.text === "That tab is the user's, not one of this session's.", refused.text);
  check("and cannot be closed", (await someone.call('browser_close_tab', { tabId: yours })).error);
  check("not even in the user's group", (await someone.call('browser_close_tab', { tabId: yoursGrouped })).error);
  check("and the user's group and tab are untouched", (await inExtension(`chrome.tabs.get(${yoursGrouped}).then((tab) => tab.groupId + ' ' + tab.url)`)) === `${yourGroup} ${base}/yours-grouped` && (await inExtension(`chrome.tabGroups.get(${yourGroup}).then((group) => group.title)`)) === 'Mine');
  await devtools.send('Target.closeTarget', { targetId });
  await devtools.send('Target.closeTarget', { targetId: groupedTargetId });

  // A tab that is gone says so.
  const goneOpen = await someone.call('browser_open_tab', { url: `${base}/gone` });
  const goneTab = tabIdOf(goneOpen.text);
  await inExtension(`chrome.tabs.remove(${goneTab})`);
  await sleep(200);
  refused = await someone.call('browser_snapshot', { tabId: goneTab });
  check('a closed tab says it was closed', refused.error && refused.text === 'That tab was closed.', refused.text);
  await someone.client.close();
} catch (error) {
  check('test run', false, error.stack);
} finally {
  devtools?.close();
  server?.close();
  // The host writes to its data folder until it has exited, so the folder goes only after that.
  const hostExited = new Promise((resolve) => (host.exitCode === null && host.signalCode === null ? host.once('exit', resolve) : resolve()));
  host.kill();
  await hostExited;
  fs.rmSync(dataDir, { recursive: true, force: true });
  if (browser) await browser.close();
  for (const dir of [folderA, folderB, folderC]) if (dir) fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
  process.exit(results.every(Boolean) ? 0 : 1);
}
