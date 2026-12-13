// Native messaging host. Chrome starts this process when the Tabhand extension connects,
// and stops it when the extension disconnects. It relays requests from local agent sessions
// (MCP servers, over a Unix socket) to the extension, and responses back. On Windows that socket
// is a named pipe (see paths.mjs), with the same token check.
//
// There is no TCP listener: web pages and other machines cannot reach it. The socket lives in a
// directory only the current user can read, and every client must present a token from that
// directory. The log records lifecycle events only, never page content, URLs or typed text.

import { execFile, execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import { readMessages, writeMessage } from './native-messaging.mjs';
import { savePdf } from './pdf.mjs';
import { WINDOWS, dataDir, logPath, socketPath, tokenPath } from './paths.mjs';
import { REQUEST_TIMEOUT_MS, RECONNECT_GRACE_MS } from './timeouts.mjs';
import { VERSION } from './version.mjs';
import { cleanLook } from '../extension/themes.js';

const SESSION_GRACE_MS = Number(process.env.TABHAND_SESSION_GRACE_MS) || 30_000;
/**
 * What the extension is told this helper's version is. A test sets it to be an install from before
 * the extension, which is what an npm side that wasn't updated looks like (test/version-drift.mjs).
 */
const HELPER_VERSION = process.env.TABHAND_HELPER_VERSION === undefined ? VERSION : process.env.TABHAND_HELPER_VERSION || null;
/**
 * What the extension answers while the user has paused Tabhand in that Chrome profile. A single
 * agent the user paused answers differently ("The user paused this agent"), which must not match:
 * this moves work to another profile, and a paused agent must stay where it was paused.
 */
export const PAUSED = /^The user paused Tabhand/;
const MAX_LINE_BYTES = 4 * 1024 * 1024;
/** Lines between hosts carry answers too (a full-page screenshot can be several MB). */
const MAX_RELAY_BYTES = 64 * 1024 * 1024;
/** How long after an agent's action finishes Chrome may still come forward for a tab it opened. */
const FOCUS_WATCH_MS = 1_500;
/** After giving the front back, how long to keep it from Chrome while a popup finishes showing. */
const FOCUS_GUARD_MS = 1_500;
/** Actions that can make a page open a tab or a popup. */
const OPENING_ACTIONS = new Set(['click', 'drag', 'press_key', 'type']);

/** The extension that started this host: Chrome passes its origin as an argument. */
const extensionId = /chrome-extension:\/\/([a-p]{32})/.exec(process.argv.join(' '))?.[1] ?? null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A Chrome profile as agents see it: an id its extension keeps for good, and the name the user gave
 * it in the toolbar panel. Extensions before 0.9 send neither, so they get a passing id.
 */
const newProfileId = () => crypto.randomBytes(4).toString('hex');
const cleanProfile = (given, fallbackId) => ({
  id: /^[A-Za-z0-9-]{4,40}$/.test(given?.id ?? '') ? given.id : fallbackId,
  name: String(given?.name ?? '').replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 100),
});
/** How agents read a profile's name: "Work", or an unnamed one by its id. */
const profileLabel = (profile) => (profile.name ? `"${profile.name}"` : `the unnamed profile ${profile.id}`);
/** The version of Tabhand in an extension or helper, as agents see it; null when it doesn't say. */
const cleanVersion = (given) => {
  const version = String(given ?? '');
  return /^\d+(\.\d+){0,2}$/.test(version) ? version.slice(0, 20) : null;
};

function log(message) {
  try {
    fs.appendFileSync(logPath(), `${new Date().toISOString()} [host ${process.pid}] ${message}\n`, { mode: 0o600 });
  } catch {}
}

function isSocketLive(path) {
  return new Promise((resolve) => {
    const probe = net.connect(path);
    probe.once('connect', () => {
      probe.destroy();
      resolve(true);
    });
    probe.once('error', () => resolve(false));
  });
}

/** The pid of the app in front (macOS only), or null. */
function frontPid() {
  if (process.platform !== 'darwin') return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile('lsappinfo', ['front'], { timeout: 2000 }, (error, asn) => {
      if (error || !asn.trim()) return resolve(null);
      execFile('lsappinfo', ['info', '-only', 'pid', asn.trim()], { timeout: 2000 }, (infoError, info) => {
        resolve(infoError ? null : Number(/pid"?\s*=\s*(\d+)/.exec(info)?.[1]) || null);
      });
    });
  });
}

/**
 * Brings apps back to the front, through AppKit (so macOS asks for no permission). Starting
 * osascript takes a few hundred milliseconds, so one stays running and takes a pid per line.
 * It exits at the end of its input, which comes when the bridge goes, however it goes. NSData's
 * length reaches JavaScript as a string, so it has to be compared as a number.
 */
export const ACTIVATOR = `ObjC.import('AppKit');
const input = $.NSFileHandle.fileHandleWithStandardInput;
let pending = '';
for (;;) {
  const data = input.availableData;
  if (Number(data.length) === 0) break;
  pending += $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding).js;
  let end;
  while ((end = pending.indexOf('\\n')) >= 0) {
    const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(pending.slice(0, end)));
    pending = pending.slice(end + 1);
    if (app.js) app.activateWithOptions($.NSApplicationActivateAllWindows);
  }
}`;

/**
 * The helper as Tabhand 0.8.0 to 0.11.0 started it, word for word. Its check for the end of input
 * never matched, so once its bridge was gone it kept a CPU core busy until the Mac restarted. Keep
 * this as it is: it's how stopLeakedActivators recognizes those helpers.
 */
export const LEAKY_ACTIVATOR = `ObjC.import('AppKit');
const input = $.NSFileHandle.fileHandleWithStandardInput;
let pending = '';
for (;;) {
  const data = input.availableData;
  if (data.length === 0) break;
  pending += $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding).js;
  let end;
  while ((end = pending.indexOf('\\n')) >= 0) {
    const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(pending.slice(0, end)));
    pending = pending.slice(end + 1);
    if (app.js) app.activateWithOptions($.NSApplicationActivateAllWindows);
  }
}`;
let activator = null;

function startActivator() {
  if (process.platform !== 'darwin' || activator) return;
  activator = spawn('osascript', ['-l', 'JavaScript', '-e', ACTIVATOR], { stdio: ['pipe', 'ignore', 'ignore'] });
  activator.on('exit', () => (activator = null));
  activator.on('error', () => (activator = null));
  activator.stdin.on('error', () => {});
}

function activate(pid) {
  startActivator();
  if (activator) activator.stdin.write(`${pid}\n`);
}

/**
 * Stops the helpers an older Tabhand left spinning (see LEAKY_ACTIVATOR). Only an osascript that
 * runs exactly that script and whose bridge is gone (launchd adopted it, so its parent is pid 1).
 * A helper whose older bridge is still running, and any other osascript, are left alone.
 */
function stopLeakedActivators() {
  if (process.platform !== 'darwin') return;
  // ps shows each newline in the script as \012.
  const leaked = `osascript -l JavaScript -e ${LEAKY_ACTIVATOR.replaceAll('\n', '\\012')}`;
  execFile('ps', ['-axww', '-o', 'pid=,ppid=,args='], { timeout: 5000, maxBuffer: 32 * 1024 * 1024 }, (error, out) => {
    if (error) return;
    let stopped = 0;
    for (const line of out.split('\n')) {
      const [, pid, ppid, args] = /^\s*(\d+)\s+(\d+) (.*)$/.exec(line) ?? [];
      if (ppid !== '1' || args !== leaked) continue;
      try {
        process.kill(Number(pid));
        stopped++;
      } catch {}
    }
    if (stopped) log(`stopped ${stopped} window helper${stopped === 1 ? '' : 's'} an older Tabhand left running`);
  });
}

/**
 * The browser that started this bridge, when it's one Tabhand doesn't work in. The browser runs the
 * helper itself, so it's our parent. Arc reads Chrome's helper folder, so the extension connects
 * there, but in Arc making a tab group and taking a screenshot of a background tab never finish:
 * an agent sent there would wait two minutes for nothing. Arc shuts down on December 22, 2026, and
 * The Browser Company points its users to Dia, which works.
 */
function unsupportedBrowser() {
  if (process.platform !== 'darwin') return null;
  try {
    const app = execFileSync('ps', ['-o', 'comm=', '-p', String(process.ppid)], { encoding: 'utf8', timeout: 2000 }).trim();
    return /\/Arc\.app\/Contents\/MacOS\/Arc$/.test(app) ? 'Arc' : null;
  } catch {
    return null;
  }
}

/** The slower way, through Launch Services, for when activating directly didn't hold. */
function openApp(pid) {
  execFile('lsappinfo', ['info', '-only', 'bundlepath', `#${pid}`], { timeout: 2000 }, (error, info) => {
    const bundle = !error && /"([^"]+\.app)"/.exec(info)?.[1];
    if (bundle) execFile('open', ['-a', bundle], { timeout: 5000 }, () => {});
  });
}

/** When the extension last said a page in an agent's tab opened a tab or a popup. */
let lastOpenedAt = 0;

/**
 * Chrome brings itself forward when a page opens a tab or a popup, even from a background tab.
 * When an agent's action did that while the user was in another app, give that app the front back,
 * as soon as it happens. The browser doing the work is entry.browserPid: this bridge's own (its
 * parent), or another browser's when a profile there does it (Brave, Edge or Dia next to Chrome).
 */
async function keepUserInFront(entry) {
  const user = await entry.frontBefore;
  if (!user || user === entry.browserPid) return;
  // Chrome can come forward a second time as it finishes showing a popup, so keep watching a
  // little while after giving the front back.
  let guardUntil = 0;
  let handedBack = 0;
  for (;;) {
    const now = Date.now();
    if (guardUntil ? now > guardUntil : (entry.respondedAt && now > entry.respondedAt + FOCUS_WATCH_MS) || now > entry.startedAt + REQUEST_TIMEOUT_MS) return;
    const opened = lastOpenedAt >= entry.startedAt || entry.responseOpened;
    if (opened && (await frontPid()) === entry.browserPid) {
      // A few times at most: past that, it's more likely the user went to the browser on purpose.
      if (handedBack === 3) return;
      if (handedBack < 2) activate(user);
      else openApp(user);
      if (!handedBack++) log('a page opened a tab and brought the browser forward; gave the front back');
      guardUntil = Date.now() + FOCUS_GUARD_MS;
      // Give the switch a moment to land before looking again.
      await sleep(200);
    }
    await sleep(25);
  }
}

/**
 * Another Chrome profile (or another copy of the extension) already runs the bridge. Exiting would
 * make this extension start a new host every 30 seconds, so stay connected instead: tell the running
 * bridge this extension is here (for `tabhand status`), and resolve once that bridge goes away.
 * While standing by, the bridge can hand this profile work (when its own profile is paused, or an
 * agent asks for this profile): each line it sends goes to `onLine`. `relay: true` tells it this
 * host knows how. `onConnect` gets the line to the bridge, for news about this profile.
 */
function standBy(info, onLine, onConnect) {
  return new Promise((resolve) => {
    const socket = net.connect(socketPath());
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      let token = '';
      try {
        token = fs.readFileSync(tokenPath(), 'utf8');
      } catch {}
      // browserPid: the browser this extension runs in (it started this host), which may not be
      // the bridge's: the bridge watches it to keep the user's app in front.
      socket.write(JSON.stringify({ type: 'standby', token, extensionId, ...info(), relay: true, browserPid: process.ppid }) + '\n');
      onConnect(socket);
    });
    socket.on('data', (data) => {
      buffer += data;
      if (buffer.length > MAX_RELAY_BYTES) {
        socket.destroy();
        return;
      }
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        try {
          onLine(socket, JSON.parse(line));
        } catch {}
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => resolve());
  });
}

export async function runHost() {
  // Crashes go in the log too: on Windows the wrapper throws stderr away. Either way the bridge
  // still stops, as Node's default does, and the extension starts a new one.
  const crash = (error) => {
    log(`crashed: ${error?.stack ?? error}`);
    process.exit(1);
  };
  process.on('uncaughtException', crash);
  process.on('unhandledRejection', crash);
  fs.mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
  fs.chmodSync(dataDir(), 0o700);
  try {
    if (fs.statSync(logPath()).size > 1_000_000) fs.truncateSync(logPath(), 0);
  } catch {}
  stopLeakedActivators();

  const unsupported = unsupportedBrowser();
  if (unsupported) {
    // Stay connected, or the extension starts a new bridge every 30 seconds, but run no bridge and
    // join none, so agents never see this browser.
    log(`started by ${unsupported}, which Tabhand doesn't support; staying out of agents' way`);
    const leave = () => process.exit(0);
    process.stdin.on('end', leave);
    process.stdin.on('close', leave);
    process.stdin.resume();
    return;
  }

  let extensionVersion = null;
  /** This Chrome profile. */
  let profile = cleanProfile(null, newProfileId());
  /** The line to the bridge while standing by, to pass on a new name for this profile. */
  let standbyLine = null;
  let sayHello;
  const hello = new Promise((resolve) => (sayHello = resolve));
  /** Handles messages from the extension other than its hello, once this host runs the bridge. */
  let onExtensionMessage = () => {};
  readMessages(process.stdin, (message) => {
    if (message.type === 'hello' || message.type === 'profile') {
      // A profile message: the user renamed this profile.
      profile = cleanProfile(message.profile, profile.id);
      // Standing by already (a slow hello, or a rename): the bridge hears it too.
      if (standbyLine && !standbyLine.destroyed) standbyLine.write(JSON.stringify({ type: 'standby-profile', profile }) + '\n');
      if (message.type === 'hello') {
        extensionVersion = String(message.version ?? '?');
        log(`extension ${extensionVersion} connected`);
        sayHello();
      }
    } else {
      onExtensionMessage(message);
    }
  });

  let server = null;
  let token = null;
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    log('stopping');
    server?.close();
    activator?.kill();
    try {
      if (token && fs.readFileSync(tokenPath(), 'utf8') === token) {
        fs.unlinkSync(tokenPath());
        fs.unlinkSync(socketPath());
      }
    } catch {}
    process.exit(0);
  };
  process.stdin.on('end', stop);
  process.stdin.on('close', stop);
  process.stdout.on('error', stop);
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  // However this process ends (a crash included), the helper goes with it.
  process.on('exit', () => activator?.kill());

  // Standing by, this profile still does work the bridge hands it while the bridge's own profile
  // is paused: requests go to this extension, and its answers go back over the same line.
  /** @type {Map<string, {socket: net.Socket, rid: number}>} */
  const relayed = new Map();
  let nextRelayed = 1;
  let bridgeLine = null;
  const toBridge = (socket, message) => {
    if (socket && !socket.destroyed) socket.write(JSON.stringify(message) + '\n');
  };
  onExtensionMessage = (message) => {
    if (message.type === 'opened') toBridge(bridgeLine, { type: 'relay-opened' });
    // The page's PDF is saved here, where the user's home folder is; the bridge only needs its path.
    if (message.type === 'print') {
      const file = keepPrint(message);
      if (file) toBridge(bridgeLine, { type: 'relay-print', tabId: message.tabId, path: file });
      return;
    }
    if (message.type !== 'response') return;
    const entry = relayed.get(message.id);
    if (!entry) return;
    relayed.delete(message.id);
    toBridge(entry.socket, { type: 'relay-response', rid: entry.rid, ok: message.ok, result: message.result, error: message.error, refusal: message.refusal });
  };
  const onBridgeLine = (socket, message) => {
    bridgeLine = socket;
    if (message.type === 'relay') {
      const id = `relay-${nextRelayed++}`;
      relayed.set(id, { socket, rid: message.rid });
      writeMessage(process.stdout, {
        type: 'request',
        id,
        sessionId: message.sessionId,
        label: message.label,
        theme: message.theme,
        look: message.look,
        cwd: message.cwd,
        cmd: message.cmd,
        params: message.params ?? {},
        userInChrome: message.userInChrome,
      });
    } else if (message.type === 'relay-away' || message.type === 'relay-back') {
      writeMessage(process.stdout, { type: message.type === 'relay-away' ? 'session-away' : 'session-back', sessionId: message.sessionId });
    } else if (message.type === 'relay-end') {
      writeMessage(process.stdout, { type: 'session-ended', sessionId: message.sessionId });
    }
  };

  while (await isSocketLive(socketPath())) {
    await Promise.race([hello, sleep(2000)]);
    log('another Chrome profile runs the bridge; standing by');
    writeMessage(process.stdout, { type: 'standby', ...(HELPER_VERSION ? { version: HELPER_VERSION } : {}) });
    await standBy(() => ({ version: extensionVersion, profile }), onBridgeLine, (socket) => (standbyLine = socket));
    relayed.clear();
    bridgeLine = null;
    standbyLine = null;
    // Several profiles may be standing by; staggered, they don't all take over at once.
    await sleep(1000 + Math.random() * 1000);
  }
  try {
    fs.unlinkSync(socketPath());
  } catch {}

  startActivator();
  token = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(tokenPath(), token, { mode: 0o600 });
  const tokenBuffer = Buffer.from(token);
  const authorized = (given) => {
    const buffer = Buffer.from(String(given ?? ''));
    return buffer.length === tokenBuffer.length && crypto.timingSafeEqual(buffer, tokenBuffer);
  };

  /** @type {Map<string, {socket: net.Socket, sessionId: string}>} sessionId -> live client */
  const sessions = new Map();
  /** @type {Map<string, NodeJS.Timeout>} sessionId -> pending end-of-session timer */
  const endTimers = new Map();
  /** sessionId -> a session whose agent went away, waiting for it: { conversation, parent, cwd, label, since } */
  const waiting = new Map();
  /** sessionId an MCP server says hello with -> the session it took over (see reclaim) */
  const aliases = new Map();

  /**
   * The session a restarted MCP server takes over: one still waiting for an agent of the same name
   * in the same conversation (Claude Code keeps it when it resumes one in a new process), or, when
   * the app doesn't say, run by the same app process in the same folder. A restarted agent whose
   * key misses can still take back its tabs (see canAdopt).
   */
  function reclaim(client) {
    const same = (gone) =>
      gone.label === client.label &&
      (client.conversation ? gone.conversation === client.conversation : Boolean(client.parent) && gone.parent === client.parent && gone.cwd === client.cwd);
    let found = null;
    for (const [sessionId, gone] of waiting) {
      if (same(gone) && (!found || gone.since > found.since)) found = { sessionId, since: gone.since };
    }
    return found?.sessionId ?? null;
  }

  /**
   * Whether a tab that belongs to another session may be taken over by this one. Only from a session
   * whose agent has gone away (never one still connected), and only by a connected session. Any
   * agent may take over a tab Tabhand opened for a session that ended: the extension only names
   * tabs of its own sessions as that session's, so a user's tab or tab group never qualifies.
   */
  function canAdopt(entry, refusal) {
    if (entry.adopted || refusal.kind !== 'session' || !Number.isInteger(refusal.tabId)) return false;
    if (!refusal.sessionId || sessions.has(refusal.sessionId)) return false;
    return sessions.has(entry.sessionId);
  }

  /** Moves a tab the extension refused into this session, then lets the caller retry its command. */
  async function adoptTab(entry, refusal) {
    const target = entry.via ?? null;
    const answer = await ask(target, entry.sessionId, 'adopt_tab', { tabId: refusal.tabId }, 10_000);
    if (!answer.ok) return false;
    homes.set(refusal.tabId, { target, sessionId: entry.sessionId });
    log('a session took over a tab an earlier session left');
    return true;
  }
  /** @type {Map<number, {socket: net.Socket, id: unknown, cmd: string, timer: NodeJS.Timeout, frontBefore?: Promise<number | null>}>} */
  const pending = new Map();
  /** Hosts of other profiles (or copies of the extension), standing by. */
  const standbys = new Set();
  // An agent's new work goes to the profile it asked for; otherwise to this one or, while this one
  // is paused, to another profile where Tabhand is on.
  /**
   * sessionId -> where the session's new work goes now: { profileId, name, pinned, want }.
   * pinned: the agent chose that profile (`want` is what it asked for), so its work stays there and
   * it hears if that profile is paused or gone, rather than ending up signed in as someone else.
   */
  const routes = new Map();
  /** tabId -> where that tab lives (a standing-by host, or null for this profile), so work on a tab
   *  always goes to the profile that has it. Chrome's tab ids are unique across profiles. */
  const homes = new Map();
  /** sessionId -> standing-by hosts that did work for the session, told when it ends. */
  const touched = new Map();
  /** tabId -> the PDF a page in it asked for (see keepPrint), until the agent hears about it. */
  const printedTabs = new Map();
  const live = (target) => Boolean(target && !target.socket.destroyed);
  /** The tab a request is about. Upload chunks name theirs as forTab, so they go where the tab is. */
  const tabOf = (params) => (Number.isInteger(params.tabId) ? params.tabId : Number.isInteger(params.forTab) ? params.forTab : null);
  /** The profile behind a target: a standing-by host's, or this one's (null). */
  const profileOf = (target) => (target ? target.standby.profile : profile);
  /** Where agents can work: this profile first, then each one standing by that can take work. */
  const usable = () => [null, ...[...standbys].filter((s) => s.standby.relay && live(s))];
  /** Where a profile is now: null for this one, its standing-by host, or undefined if it isn't connected. */
  const targetOf = (profileId) => (profileId === profile.id ? null : usable().find((t) => t && t.standby.profile.id === profileId));
  /** The profile's tabs this session has, as far as the bridge knows. */
  const tabsAt = (target, sessionId) => [...homes.values()].filter((home) => home.sessionId === sessionId && home.target === target).length;
  let nextId = 1;

  /** The profile an agent asked for, by name (or a part of one only it has) or by id. */
  function findProfile(query) {
    const wanted = String(query).trim().replace(/^"(.*)"$/, '$1').toLowerCase();
    const targets = usable();
    const exact = targets.filter((t) => [profileOf(t).id.toLowerCase(), profileOf(t).name.toLowerCase()].includes(wanted));
    const matches = exact.length ? exact : targets.filter((t) => Boolean(wanted) && profileOf(t).name.toLowerCase().includes(wanted));
    if (matches.length === 1) return { target: matches[0] };
    const names = (list) => list.map((t) => profileLabel(profileOf(t))).join(', ');
    if (matches.length) return { error: `More than one Chrome profile matches "${query}": ${names(matches)}. Ask the user which one they mean.` };
    return {
      error: `No Chrome profile with Tabhand is called "${query}". ${targets.length === 1 ? 'Only one profile has Tabhand' : 'The profiles with Tabhand are'}: ${names(targets)}. Ask the user which one they mean (browser_list_profiles shows them).`,
    };
  }

  /** Points a session's new work at the profile the agent chose. */
  function pin(sessionId, target, want) {
    routes.set(sessionId, { profileId: profileOf(target).id, name: profileLabel(profileOf(target)), pinned: true, want });
  }

  /**
   * The session's route, with a choice carried over from before the bridge moved looked up now, if
   * that profile has connected. `problem` says why it can't be found yet.
   */
  function routeOf(sessionId) {
    const route = routes.get(sessionId);
    if (!route?.pinned || route.profileId) return { route };
    const found = findProfile(route.want);
    if (found.error) return { route, problem: found.error };
    pin(sessionId, found.target, route.want);
    return { route: routes.get(sessionId) };
  }

  const toExtension = (message) => writeMessage(process.stdout, message);

  const send = (socket, message) => {
    if (!socket.destroyed) socket.write(JSON.stringify(message) + '\n');
  };

  function onClientLine(client, line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }

    if (message.type === 'hello') {
      const sessionId = String(message.sessionId ?? '');
      if (!authorized(message.token) || !/^[A-Za-z0-9-]{8,64}$/.test(sessionId)) {
        send(client.socket, { type: 'error', error: 'Unauthorized' });
        client.socket.destroy();
        return;
      }
      client.label = String(message.label ?? 'Agent').replace(/[^\p{L}\p{N} ._-]/gu, '').slice(0, 40) || 'Agent';
      client.theme = /^[a-z]{1,16}$/.test(message.theme) ? message.theme : 'agent';
      // A name, color and icon for this agent's cursor, from `tabhand cursor`. The extension checks them again.
      client.look = cleanLook(message.look) ?? undefined;
      client.conversation = typeof message.conversation === 'string' && /^[\w-]{8,100}$/.test(message.conversation) ? message.conversation : null;
      client.parent = Number.isInteger(message.parent) && message.parent > 1 ? message.parent : null;
      client.cwd = typeof message.cwd === 'string' ? message.cwd.slice(0, 1000) : '';
      // A session coming back keeps its id; a new one may be a restarted MCP server taking over.
      const known = aliases.get(sessionId) ?? (sessions.has(sessionId) || waiting.has(sessionId) ? sessionId : null);
      const id = known ?? reclaim(client) ?? sessionId;
      const takenOver = id !== sessionId || sessions.has(id) || waiting.has(id);
      if (id !== sessionId) aliases.set(sessionId, id);
      client.sessionId = id;
      // A conversation is the session's own: a server that took it over without one did not end
      // it, so a later server in that conversation can still find it.
      if (!client.conversation) client.conversation = waiting.get(id)?.conversation ?? sessions.get(id)?.conversation ?? null;
      clearTimeout(endTimers.get(id));
      endTimers.delete(id);
      waiting.delete(id);
      const previous = sessions.get(id);
      if (previous && previous.socket !== client.socket) previous.socket.destroy();
      sessions.set(id, client);
      if (takenOver) {
        // The session's tabs are still its own in the extension: it is at work again.
        toExtension({ type: 'session-back', sessionId: id });
        for (const target of touched.get(id) ?? []) send(target.socket, { type: 'relay-back', sessionId: id });
      }
      // Back after the bridge moved to another profile: its choice of profile still stands. That
      // profile may not have reconnected yet, so it's looked up when the session's next tab opens.
      if (message.profile && !routes.get(id)?.pinned) {
        const want = String(message.profile).slice(0, 80);
        routes.set(id, { profileId: null, name: `"${want}"`, pinned: true, want });
      }
      // The agent says hello with this id from now on, so a helper that restarts (with Chrome's
      // extension, say) still knows it by the session it took over.
      send(client.socket, { type: 'welcome', version: VERSION, extension: cleanVersion(extensionVersion), profiles: true, sessionId: id });
      log(known || id === sessionId ? 'session connected' : 'session taken over by a restarted agent');
      return;
    }

    if (message.type === 'standby') {
      if (!authorized(message.token)) {
        client.socket.destroy();
        return;
      }
      client.standby = {
        extensionId: /^[a-p]{32}$/.test(message.extensionId) ? message.extensionId : null,
        version: message.version ? String(message.version).slice(0, 20) : null,
        relay: message.relay === true,
        profile: cleanProfile(message.profile, newProfileId()),
        // Hosts before 0.11.2 don't say; then assume the bridge's own browser, as before.
        browserPid: Number.isInteger(message.browserPid) && message.browserPid > 1 ? message.browserPid : process.ppid,
      };
      standbys.add(client);
      log('another Chrome profile is standing by');
      return;
    }
    if (message.type === 'standby-profile' && client.standby) {
      client.standby.profile = cleanProfile(message.profile, client.standby.profile.id);
      return;
    }

    if (message.type === 'relay-response' && client.standby) {
      if (pending.get(message.rid)?.via === client) answered(message.rid, message);
      return;
    }
    if (message.type === 'relay-opened' && client.standby) {
      lastOpenedAt = Date.now();
      return;
    }
    if (message.type === 'relay-print' && client.standby) {
      if (Number.isInteger(message.tabId) && typeof message.path === 'string') notePrint(message.tabId, message.path);
      return;
    }

    if (message.type === 'request') {
      if (!client.sessionId) {
        send(client.socket, { type: 'response', id: message.id, ok: false, error: 'Unauthorized' });
        return;
      }
      const cmd = String(message.cmd ?? '');
      let params = message.params ?? {};
      const fail = (error) => send(client.socket, { type: 'response', id: message.id, ok: false, error });
      if (Object.hasOwn(bridgeCommands, cmd)) {
        bridgeCommands[cmd](client.sessionId).then(
          (result) => send(client.socket, { type: 'response', id: message.id, ok: true, result }),
          (error) => fail(String(error?.message ?? error)),
        );
        return;
      }
      if (cmd === 'open_tab' && params.profile !== undefined) {
        const { profile: want, ...rest } = params;
        params = rest;
        if (want !== null && String(want).trim()) {
          const found = findProfile(want);
          if (found.error) return fail(found.error);
          pin(client.sessionId, found.target, String(want).slice(0, 80));
        }
      }
      const id = nextId++;
      const entry = { socket: client.socket, id: message.id, cmd, params, startedAt: Date.now(), sessionId: client.sessionId, label: client.label, theme: client.theme, look: client.look, cwd: client.cwd, tried: new Set() };
      pending.set(id, entry);
      armTimeout(id, entry);
      if (OPENING_ACTIONS.has(cmd)) {
        // The extension needs to know where the user is: it only hands a Chrome window the focus
        // back when the user was in Chrome, since focusing one brings Chrome to the front.
        entry.frontBefore = frontPid();
        entry.frontBefore.then((pid) => {
          entry.userPid = pid;
          forwardRequest(id, entry);
          // After forward, so entry.browserPid says which browser does the work.
          keepUserInFront(entry).catch(() => {});
        });
      } else {
        forwardRequest(id, entry);
      }
    }
  }

  /** Where a request goes: to the tab's own profile, or the profile the session chose or moved to. */
  function forwardRequest(id, entry) {
    // Work on a tab goes where the tab is.
    const tabId = tabOf(entry.params);
    const home = tabId === null ? undefined : homes.get(tabId);
    if (home) {
      if (live(home.target)) relay(home.target, id, entry);
      else toHere(id, entry);
      return;
    }
    // New work goes to the profile the agent chose, or where the session's work moved, or here.
    const { route, problem } = routeOf(entry.sessionId);
    // Whether the agent chose this profile, as of now: it may choose another before the answer.
    entry.pinned = Boolean(route?.pinned);
    const target = route ? targetOf(route.profileId) : null;
    if (target === undefined && route.pinned) {
      answered(id, {
        ok: false,
        error: `Tabhand can't reach ${route.name}, the Chrome profile you chose: its Chrome window may be closed, or Tabhand may be off there. Ask the user to open it, or choose another profile with browser_open_tab's profile option (browser_list_profiles shows them).${problem ? ` (${problem})` : ''}`,
      });
    } else if (target) {
      relay(target, id, entry);
    } else {
      toHere(id, entry);
    }
  }

  /** Bounds a request that Chrome may never answer; also used again after a tab is taken back. */
  function armTimeout(id, entry) {
    entry.timer = setTimeout(() => {
      pending.delete(id);
      // It may have done something over there before going quiet: that profile hears when the session ends.
      if (entry.via) {
        if (!touched.has(entry.sessionId)) touched.set(entry.sessionId, new Set());
        touched.get(entry.sessionId).add(entry.via);
      }
      send(entry.socket, { type: 'response', id: entry.id, ok: false, error: 'Chrome did not answer in time.' });
    }, REQUEST_TIMEOUT_MS);
  }

  function onClientClosed(client) {
    if (standbys.delete(client)) {
      // That profile went away, with its tabs; work out with it won't come back. A session that
      // chose it keeps its choice, and hears that it's gone.
      for (const [sessionId, route] of routes) if (!route.pinned && route.profileId === client.standby.profile.id) routes.delete(sessionId);
      for (const [tabId, home] of homes) if (home.target === client) homes.delete(tabId);
      for (const hosts of touched.values()) hosts.delete(client);
      for (const [id, entry] of pending) if (entry.via === client) answered(id, { ok: false, error: 'The Chrome profile doing this was closed. Try again.' });
    }
    const { sessionId } = client;
    if (!sessionId || sessions.get(sessionId) !== client) return;
    sessions.delete(sessionId);
    const since = Date.now();
    waiting.set(sessionId, { conversation: client.conversation, parent: client.parent, cwd: client.cwd, label: client.label, since });
    // The extension keeps the session's tabs for the same while, so a restarted agent can take them
    // back (by reclaim, or by adoption when its app process changed).
    toExtension({ type: 'session-away', sessionId });
    for (const target of touched.get(sessionId) ?? []) send(target.socket, { type: 'relay-away', sessionId });
    // Agents reconnect after hiccups, and an agent's app may restart its MCP server: the session only
    // ends once its agent stays away for RECONNECT_GRACE_MS.
    const end = () => {
      endTimers.delete(sessionId);
      waiting.delete(sessionId);
      for (const [alias, id] of aliases) if (id === sessionId || alias === sessionId) aliases.delete(alias);
      toExtension({ type: 'session-ended', sessionId });
      for (const target of touched.get(sessionId) ?? []) send(target.socket, { type: 'relay-end', sessionId });
      touched.delete(sessionId);
      routes.delete(sessionId);
      for (const [tabId, home] of homes) if (home.sessionId === sessionId) homes.delete(tabId);
      log('session ended');
    };
    const check = () => {
      if (Date.now() - since < RECONNECT_GRACE_MS) {
        endTimers.set(sessionId, setTimeout(check, SESSION_GRACE_MS));
        return;
      }
      end();
    };
    endTimers.set(sessionId, setTimeout(check, SESSION_GRACE_MS));
  }

  server = net.createServer((socket) => {
    const client = { socket, sessionId: '', label: '', theme: 'agent' };
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (data) => {
      buffer += data;
      if (buffer.length > (client.standby ? MAX_RELAY_BYTES : MAX_LINE_BYTES)) {
        socket.destroy();
        return;
      }
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (line.trim()) onClientLine(client, line);
      }
    });
    socket.on('close', () => onClientClosed(client));
    socket.on('error', () => {});
  });

  /** Sends a request to this profile's extension. */
  /**
   * Notes which browser does a request, and whether the user was in that browser when it came in
   * (known for actions that can open a tab), which tells its extension whether it may focus one of
   * its windows: that would bring the browser to the front.
   */
  function aim(entry, browserPid) {
    entry.browserPid = browserPid;
    entry.userInChrome = entry.userPid === undefined || entry.userPid === null ? undefined : entry.userPid === browserPid;
  }

  function toHere(id, entry) {
    entry.via = null;
    entry.triedHere = true;
    aim(entry, process.ppid);
    toExtension({ type: 'request', id, sessionId: entry.sessionId, label: entry.label, theme: entry.theme, look: entry.look, cwd: entry.cwd || undefined, cmd: entry.cmd, params: entry.params, userInChrome: entry.userInChrome });
  }

  /** Hands a request to a standing-by host, whose extension does it in that profile. */
  function relay(target, id, entry) {
    entry.via = target;
    entry.tried.add(target);
    aim(entry, target.standby.browserPid);
    send(target.socket, { type: 'relay', rid: id, sessionId: entry.sessionId, label: entry.label, theme: entry.theme, look: entry.look, cwd: entry.cwd || undefined, cmd: entry.cmd, params: entry.params, userInChrome: entry.userInChrome });
  }

  /** Asks one profile something for the bridge itself; resolves with its answer, whatever it is. */
  function ask(target, sessionId, cmd, params, ms = 5_000) {
    return new Promise((resolve) => {
      const id = nextId++;
      const caller = sessions.get(sessionId);
      const entry = { cmd, params, sessionId, label: caller?.label ?? 'Tabhand', theme: caller?.theme ?? 'agent', look: caller?.look, cwd: caller?.cwd, tried: new Set(), asked: resolve };
      entry.timer = setTimeout(() => answered(id, { ok: false, error: 'Chrome did not answer in time.' }), ms);
      pending.set(id, entry);
      if (target) relay(target, id, entry);
      else toHere(id, entry);
    });
  }

  /** Each profile agents can use, whether Tabhand is on there, and this session's tabs in it. */
  async function survey(sessionId) {
    const targets = usable();
    const answers = await Promise.all(targets.map((target) => ask(target, sessionId, 'list_tabs', {})));
    return targets.map((target, i) => ({
      target,
      profile: profileOf(target),
      answer: answers[i],
      state: answers[i].ok ? 'on' : PAUSED.test(String(answers[i].error ?? '')) ? 'paused' : 'not answering',
    }));
  }

  /** Requests about every profile, which the bridge answers itself. */
  const bridgeCommands = {
    async profiles(sessionId) {
      const { route } = routeOf(sessionId);
      const found = await survey(sessionId);
      const routed = route && found.find((p) => p.profile.id === route.profileId);
      // Where browser_open_tab would put a new tab now (see forward and answered).
      const next = route?.pinned ? routed : [routed, ...found].find((p) => p?.state === 'on');
      const outdated = [...standbys].filter((s) => !s.standby.relay && live(s));
      return {
        profiles: [
          ...found.map((p) => ({
            id: p.profile.id,
            name: p.profile.name,
            state: p.state,
            // The version of Tabhand in that profile's extension, and whether its helper runs the bridge.
            version: cleanVersion(p.target ? p.target.standby.version : extensionVersion),
            bridge: !p.target,
            tabs: p.answer.ok ? (p.answer.result?.tabs ?? []).length : tabsAt(p.target, sessionId),
            // The user paused this agent there: the profile is on, but this session's steps fail.
            agentPaused: Boolean(p.answer.ok && p.answer.result?.agentPaused),
            newTabs: p === next,
            chosen: Boolean(route?.pinned && p === routed),
          })),
          // Hosts that started before Tabhand was updated can't take work until Chrome restarts them.
          ...outdated.map((s) => ({ id: s.standby.profile.id, name: s.standby.profile.name, state: 'outdated', version: cleanVersion(s.standby.version), bridge: false, tabs: 0, newTabs: false, chosen: false })),
        ],
        chosenMissing: route?.pinned && !routed ? route.name : null,
      };
    },

    // A session can have tabs in several profiles: list them all.
    async list_tabs(sessionId) {
      const found = await survey(sessionId);
      const several = found.length > 1;
      const tabs = [];
      const notes = [];
      for (const p of found) {
        if (p.answer.ok) {
          if (p.answer.result?.agentPaused) {
            notes.push(`The user paused this agent in Tabhand${several ? ` in ${profileLabel(p.profile)}` : ''}. Every step there fails until they press Resume next to it in Tabhand's toolbar panel.`);
          }
          for (const tab of p.answer.result?.tabs ?? []) {
            if (Number.isInteger(tab?.tabId)) homes.set(tab.tabId, { target: p.target, sessionId });
            tabs.push(several ? { ...tab, profile: profileLabel(p.profile) } : tab);
          }
          // Tabs an earlier session left open: the extension found them by its own record of that
          // session; only sessions whose agent is gone are offered, whichever agent or folder they
          // were. Until a session takes one over, it stays with the session that left it, so a tab
          // another connected session has taken since is never routed on this session's behalf.
          for (const tab of p.answer.result?.left ?? []) {
            if (!Number.isInteger(tab?.tabId) || !tab.sessionId || sessions.has(tab.sessionId)) continue;
            const known = homes.get(tab.tabId);
            if (known && sessions.has(known.sessionId)) continue;
            homes.set(tab.tabId, { target: p.target, sessionId: tab.sessionId });
            tabs.push({ tabId: tab.tabId, title: tab.title, url: tab.url, left: true, ...(several ? { profile: profileLabel(p.profile) } : {}) });
          }
          continue;
        }
        const away = tabsAt(p.target, sessionId);
        if (away) {
          notes.push(`${away === 1 ? 'One more tab is' : `${away} more tabs are`} in ${profileLabel(p.profile)}, where ${p.state === 'paused' ? 'Tabhand is paused' : "Chrome isn't answering"}.`);
        }
      }
      if (!found.some((p) => p.answer.ok)) throw new Error(String(found[0].answer.error ?? 'Chrome did not answer.'));
      return { tabs, notes };
    },
  };

  /** The tabs an answer names: the one acted on, any it opened, or the session's list. */
  const tabsIn = (result) =>
    [result?.tabId, ...(result?.opened ?? []).map((t) => t?.tabId), ...(result?.tabs ?? []).map((t) => t?.tabId)].filter(Number.isInteger);

  /** Remembers the PDF waiting for a tab, newest last so the cap below drops the oldest. */
  function notePrint(tabId, file) {
    printedTabs.delete(tabId);
    printedTabs.set(tabId, file);
    if (printedTabs.size > 20) printedTabs.delete(printedTabs.keys().next().value);
  }

  /** Saves the PDF a page asked to print (see pdf.mjs) and returns its path, or null. */
  function keepPrint({ tabId, title, data }) {
    if (!Number.isInteger(tabId)) return null;
    try {
      const file = savePdf({ title, data });
      notePrint(tabId, file);
      log('a page asked to print; saved it as a PDF');
      return file;
    } catch (error) {
      log(`could not save a PDF a page asked to print: ${error?.message ?? error}`);
      return null;
    }
  }

  /** The PDF waiting for the tab this answer is about, if there is one. */
  function printedFor(entry, result) {
    for (const tabId of [tabOf(entry.params), result?.tabId, result?.closed, ...tabsIn(result)]) {
      if (!Number.isInteger(tabId) || !printedTabs.has(tabId)) continue;
      const file = printedTabs.get(tabId);
      printedTabs.delete(tabId);
      return file;
    }
    return null;
  }

  /** A profile answered a request: this one's extension, or a standing-by host it went to. */
  function answered(id, message) {
    const entry = pending.get(id);
    if (!entry) return;
    if (entry.asked) {
      pending.delete(id);
      clearTimeout(entry.timer);
      entry.asked(message);
      return;
    }
    // The extension said which session owns the tab. A restarted agent whose reclaim key missed
    // (its app process changed, and it has no conversation id) takes it back, then the command runs.
    if (!message.ok && message.refusal && canAdopt(entry, message.refusal)) {
      pending.delete(id);
      clearTimeout(entry.timer);
      adoptTab(entry, message.refusal).then(
        (adopted) => {
          if (!adopted) {
            send(entry.socket, { type: 'response', id: entry.id, ok: false, error: String(message.error ?? '') });
            return;
          }
          entry.adopted = true;
          pending.set(id, entry);
          armTimeout(id, entry);
          if (entry.via) relay(entry.via, id, entry);
          else toHere(id, entry);
        },
        (error) => send(entry.socket, { type: 'response', id: entry.id, ok: false, error: String(error?.message ?? error) }),
      );
      return;
    }
    const paused = !message.ok && PAUSED.test(String(message.error ?? ''));
    const route = routes.get(entry.sessionId);
    const where = profileLabel(profileOf(entry.via));
    if (paused && tabOf(entry.params) === null) {
      if (entry.pinned) {
        message = {
          ...message,
          error: `Tabhand is paused in ${where}, the Chrome profile you chose. Ask the user to click the Tabhand icon in that profile's Chrome toolbar and press Resume, or choose another profile with browser_open_tab's profile option.`,
        };
      } else {
        // Paused in that profile: new work can go to this profile or to another one standing by,
        // wherever Tabhand is on.
        if (route && !route.pinned && route.profileId === profileOf(entry.via).id) routes.delete(entry.sessionId);
        if (!entry.triedHere) {
          toHere(id, entry);
          return;
        }
        const next = usable().find((target) => target && !entry.tried.has(target));
        if (next) {
          relay(next, id, entry);
          return;
        }
      }
    } else if (paused && usable().length > 1) {
      // Work on a tab waits for its profile: the tab isn't anywhere else.
      const stuck = route?.pinned && route.profileId === profileOf(entry.via).id;
      message = {
        ...message,
        error: `${message.error} This tab is in ${where}. ${stuck ? 'To carry on without it, choose another profile with browser_open_tab\'s profile option.' : 'To carry on without it, open a new tab with browser_open_tab: it opens in another profile if Tabhand is on there.'}`,
      };
    }
    pending.delete(id);
    clearTimeout(entry.timer);
    if (entry.via) {
      if (!touched.has(entry.sessionId)) touched.set(entry.sessionId, new Set());
      touched.get(entry.sessionId).add(entry.via);
      const moved = entry.via.standby.profile;
      if (message.ok && !route?.pinned && route?.profileId !== moved.id) {
        routes.set(entry.sessionId, { profileId: moved.id, name: profileLabel(moved), pinned: false });
        log('this profile is paused; a session moved to another profile');
      }
    }
    if (message.ok) for (const tabId of tabsIn(message.result)) homes.set(tabId, { target: entry.via ?? null, sessionId: entry.sessionId });
    let result = message.result;
    if (entry.cmd === 'diagnostics' && message.ok) {
      // Which copy of the extension is connected, and which others are standing by.
      result = { ...result, bridge: { version: VERSION, extensionId, profile, others: [...standbys].map((client) => client.standby) } };
    }
    // With several profiles, the agent hears which one its new tab opened in.
    if (entry.cmd === 'open_tab' && message.ok) result = { ...result, profileId: profileOf(entry.via).id, ...(usable().length > 1 ? { profile: where } : {}) };
    // A page in this tab asked to print while the step ran: its PDF's path goes with the answer.
    if (message.ok) {
      const printed = printedFor(entry, result);
      if (printed) result = { ...result, printed };
    }
    entry.responseOpened = Boolean(message.ok && message.result?.opened?.length);
    entry.respondedAt = Date.now();
    send(entry.socket, { type: 'response', id: entry.id, ok: message.ok, result, error: message.error });
  }

  onExtensionMessage = (message) => {
    if (message.type === 'opened') lastOpenedAt = Date.now();
    if (message.type === 'response') answered(message.id, message);
    if (message.type === 'print') keepPrint(message);
  };

  server.listen(socketPath(), () => {
    // A named pipe has no file mode to set.
    if (!WINDOWS) fs.chmodSync(socketPath(), 0o600);
    log('listening');
    toExtension({ type: 'active', ...(HELPER_VERSION ? { version: HELPER_VERSION } : {}) });
  });
}
