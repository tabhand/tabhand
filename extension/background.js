// Tabhand extension service worker.
//
// Agents never touch the user's tabs: each agent session gets its own tabs, opened in the
// background (active: false) inside a tab group named after the agent. All control goes through
// chrome.debugger on those tabs only, which works without raising Chrome or switching tabs.
// Focus emulation keeps background tabs rendering, so screenshots and input work there.

import { badgeImage, tabhandBadge } from './badge.js';
import { tabhandCursor } from './cursor.js';
import { cleanName, isFrameRole, renderSnapshot } from './snapshot.js';
import { errorFromChrome, explainRefusal, restrictedPage, restrictedPageMessage } from './restricted-pages.js';
import { runCounter } from './review-nudge.js';
import { cleanLook, themeFor } from './themes.js';
import { helperOutdated, oldHelperNote } from './versions.js';
import * as windows from './windows.js';

const HOST_NAME = 'dev.tabhand.bridge';
const VERSION = chrome.runtime.getManifest().version;
const ALLOWED_SCHEMES = new Set(['http:', 'https:']);

const SETUP_URL = 'https://tabhand.dev/docs#setup';

/** @type {chrome.runtime.Port | null} */
let port = null;
let paused = false;
/**
 * The helper on the computer: 'on' (connected), 'missing' (`npx tabhand setup` hasn't run yet),
 * 'standby' (another Chrome profile has it, so agents use that one) or 'off'.
 */
let helper = 'off';
/** Set on first install: show the setup page if the helper turns out to be missing. */
let welcomePending = false;
/** Whether the user was in Chrome when the latest agent action began, and when (the helper says; older ones don't). */
let userInChrome = { value: undefined, at: 0 };
/** Set once the helper says it's 0.8 or later: older ones can't pass dialogs on to the agent. */
let helperAnswersDialogs = false;
/** The helper's own version, once it says ('' for one from before it said). null until one connects. */
let helperVersion = null;
/** Sessions whose agent has been told the helper on this computer is older than the extension. */
const toldOldHelper = new Set();

/** sessionId -> { label, theme, cwd, goneAt, groupId, windowId, tabIds: number[] } (persisted across worker restarts) */
let sessions = {};
const ready = Promise.all([chrome.storage.session.get(['sessions', 'paused']), chrome.storage.local.get('sessions')]).then(async ([stored, kept]) => {
  sessions = stored.sessions ?? (await restore(kept.sessions ?? {}));
  paused = stored.paused ?? false;
  updateBadge();
});
// Chrome forgets storage.session when it reloads the extension (an update does), so sessions are
// kept in storage.local too, for agents still at work then (see restore).
const save = () => Promise.all([chrome.storage.session.set({ sessions, paused }), chrome.storage.local.set({ sessions })]);

/**
 * How long a session whose agent went away keeps its tabs, so a restarted agent can take them back.
 * It matches the bridge's RECONNECT_GRACE_MS (src/timeouts.mjs). After Chrome restarts, tab and
 * group ids change and restore drops these sessions: their tabs become the user's.
 */
const GONE_KEEP_MS = 48 * 60 * 60_000;

/** Ends sessions whose agent has been gone past GONE_KEEP_MS, so their tabs become the user's. */
async function expireGoneSessions() {
  for (const [sessionId, session] of Object.entries(sessions)) {
    if (session.goneAt && Date.now() - session.goneAt > GONE_KEEP_MS) await endSession(sessionId);
  }
}
ready.then(() => expireGoneSessions()).catch(() => {});

/**
 * Sessions from before Chrome reloaded the extension, so that agents at work keep their tabs and
 * their next tab joins the same group. Only tabs still in the session's own tab group come back.
 * After Chrome restarts, tabs and groups have new ids, so nothing matches: a tab of the user's that
 * gets an old tab id never goes to an agent.
 */
async function restore(kept) {
  const restored = {};
  for (const [sessionId, session] of Object.entries(kept)) {
    if (!Number.isInteger(session?.groupId) || !Array.isArray(session.tabIds)) continue;
    try {
      await chrome.tabGroups.get(session.groupId);
    } catch {
      continue;
    }
    const inGroup = new Set((await chrome.tabs.query({ groupId: session.groupId })).map((tab) => tab.id));
    const tabIds = session.tabIds.filter((tabId) => inGroup.has(tabId));
    if (tabIds.length) restored[sessionId] = { ...session, tabIds };
  }
  await chrome.storage.session.set({ sessions: restored });
  await chrome.storage.local.set({ sessions: restored });
  return restored;
}

/**
 * This Chrome profile, as agents see it: an id kept for good, and the name the user gives it in
 * the toolbar panel. Agents use the name to tell profiles apart.
 */
const profile = { id: '', name: '' };
/** Where people run setup, for the toolbar tooltip: Terminal on a Mac, PowerShell on Windows. */
let terminal = 'Terminal';
chrome.runtime
  .getPlatformInfo()
  .then(({ os }) => {
    terminal = os === 'win' ? 'PowerShell' : 'Terminal';
    updateBadge();
  })
  .catch(() => {});
const profileReady = chrome.storage.local.get(['profileId', 'profileName']).then(async (stored) => {
  profile.id = stored.profileId ?? crypto.randomUUID().slice(0, 8);
  profile.name = stored.profileName ?? '';
  if (!stored.profileId) await chrome.storage.local.set({ profileId: profile.id });
  updateBadge();
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.cursorLook) {
    chosenLook = cleanLook(changes.cursorLook.newValue);
    void restyleSessions();
  }
  if (!changes.profileName) return;
  profile.name = changes.profileName.newValue ?? '';
  port?.postMessage({ type: 'profile', profile });
  updateBadge();
});

// ---------------------------------------------------------------- cursor look

/**
 * The name and color the user picked in the toolbar panel for every agent in this profile, like a
 * team's name and brand color. It wins over the look an agent's setup asked for (`tabhand cursor`
 * on the computer), which wins over the agent's own theme.
 */
let chosenLook = null;
const lookReady = chrome.storage.local.get('cursorLook').then((stored) => {
  chosenLook = cleanLook(stored.cursorLook);
});

/** How a session's agent shows in its tabs: its cursor's name, theme and icon, and its tab group's. */
function lookOf(session) {
  const look = chosenLook ?? session?.look ?? {};
  return { label: look.name || session?.label, theme: look.color || session?.theme, icon: look.icon, iconShape: look.iconShape, iconColors: look.iconColors };
}

/** The whole theme a session's cursor, tab icon and tab group wear. */
function themeOf(session) {
  const { label, theme, icon, iconShape, iconColors } = lookOf(session);
  return themeFor(theme, { icon, label, iconShape, iconColors });
}

/** Puts a new look on every agent's tab group, cursor and tab icon at once. */
async function restyleSessions() {
  await ready;
  for (const session of Object.values(sessions)) {
    if (session.groupId !== null) {
      await chrome.tabGroups.update(session.groupId, { title: lookOf(session).label, color: themeOf(session).group }).catch(() => {});
    }
    for (const tabId of session.tabIds) {
      if (!attached.has(tabId)) continue;
      badged.delete(tabId);
      void presentCursor(tabId);
    }
  }
}

// ---------------------------------------------------------------- host connection

function connect() {
  if (port) return;
  helperVersion = null;
  try {
    port = chrome.runtime.connectNative(HOST_NAME);
  } catch {
    port = null;
    return;
  }
  port.onMessage.addListener(onHostMessage);
  port.onDisconnect.addListener(() => {
    const error = chrome.runtime.lastError?.message ?? '';
    port = null;
    // "Specified native messaging host not found": setup hasn't registered the helper yet.
    setHelper(/not found/i.test(error) ? 'missing' : 'off');
    if (helper === 'missing' && welcomePending) {
      welcomePending = false;
      chrome.tabs.create({ url: SETUP_URL }).catch(() => {});
    }
  });
  const connecting = port;
  profileReady.then(() => connecting.postMessage({ type: 'hello', version: VERSION, profile })).catch(() => {});
  // Only call it on once the helper stays: a missing one disconnects straight away.
  setTimeout(() => {
    if (port === connecting) setHelper('on');
  }, 1500);
}

function setHelper(state) {
  if (helper === state) return;
  helper = state;
  updateBadge();
}

/** Whether the helper on this computer is older than this extension (or too old to say which it is). */
const helperIsOld = () => (helper === 'on' || helper === 'standby') && helperOutdated(helperVersion, VERSION);

chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === 'install') welcomePending = true;
  connect();
});
chrome.alarms.create('tabhand-tick', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => {
  connect();
  detachIdleTabs();
  expireGoneSessions().catch(() => {});
});
connect();

/** Finished agent steps in this profile, kept on this computer for the review nudge in the toolbar panel. */
const completedRuns = runCounter(chrome.storage.local);

async function onHostMessage(message) {
  await Promise.all([ready, lookReady]);
  welcomePending = false;
  if (message.type === 'standby' || message.type === 'active') {
    helperAnswersDialogs = true;
    helperVersion = typeof message.version === 'string' ? message.version.slice(0, 20) : '';
    setHelper(message.type === 'standby' ? 'standby' : 'on');
    updateBadge();
    return;
  }
  if (message.type === 'session-away') {
    const session = sessions[message.sessionId];
    if (!session) return;
    session.goneAt = Date.now();
    // Its tabs are idle now, not two minutes after the agent's last step: the next sweep lets go
    // of their debuggers (the cursor fades, the icon comes back). A returning agent reattaches.
    for (const tabId of session.tabIds) lastUsed.delete(tabId);
    await save();
    updateBadge();
    return;
  }
  if (message.type === 'session-back') {
    const session = sessions[message.sessionId];
    if (!session?.goneAt) return;
    delete session.goneAt;
    await save();
    updateBadge();
    return;
  }
  if (message.type === 'session-ended') {
    toldOldHelper.delete(message.sessionId);
    await endSession(message.sessionId);
    return;
  }
  if (message.type !== 'request') return;
  if (typeof message.userInChrome === 'boolean') userInChrome = { value: message.userInChrome, at: Date.now() };
  const handler = handlers[message.cmd];
  try {
    if (!handler) throw new Error(`Unknown command: ${message.cmd}`);
    if (paused && message.cmd !== 'reload_extension') {
      throw new Error('The user paused Tabhand in Chrome. Ask them to click the Tabhand icon in Chrome’s toolbar and press Resume.');
    }
    // list_tabs still answers: the bridge asks it in the agent's own session to learn whether Tabhand
    // is on in each profile, and an error there would read as "not answering" and move the agent on.
    if (sessions[message.sessionId]?.paused && !['reload_extension', 'list_tabs'].includes(message.cmd)) throw new AgentPaused();
    const params = message.params ?? {};
    // The look `tabhand cursor` set on the computer, if the agent's helper sent one (0.12 on).
    const look = cleanLook(message.look);
    const session = sessions[message.sessionId];
    if (session) {
      session.look = look;
      if (typeof message.cwd === 'string') session.cwd = message.cwd.slice(0, 1000);
      // A command proves its agent is here, even if a bridge that went away couldn't say so.
      delete session.goneAt;
    }
    const run = () => handler(message.sessionId, message.label, params, message.theme, look, message.cwd);
    // Steps in a tab can be cut short by a dialog; closing a tab or answering one can't.
    const result =
      Number.isInteger(params.tabId) && !['handle_dialog', 'close_tab'].includes(message.cmd)
        ? await withDialogs(message.sessionId, params.tabId, message.cmd, run)
        : await run();
    // A print this step asked for comes back with it, so its result can name the PDF. Opening a tab
    // counts too: its page can print as it loads.
    const stepTab = Number.isInteger(params.tabId) ? params.tabId : result?.tabId;
    if (Number.isInteger(stepTab)) await notePrintAsked(stepTab);
    const pdf = printing.get(stepTab);
    if (pdf) await Promise.race([pdf, sleep(PRINT_WAIT_MS)]);
    port?.postMessage({ type: 'response', id: message.id, ok: true, result: noteOldHelper(message.sessionId, message.cmd, result) });
    completedRuns.note(message.cmd);
  } catch (error) {
    const said = (await explainFailure(error, message)) ?? String(error?.message ?? error);
    port?.postMessage({ type: 'response', id: message.id, ok: false, error: said, refusal: error?.refusal });
  }
}

/**
 * What an agent should read instead of the error Chrome gave for a page it keeps extensions off,
 * or null to keep the error. The tab's address is read now, as the step has left it. Chrome drops
 * the debugger as a tab commits to one of these pages, a moment before its address shows, so a tab
 * still loading is looked at again for a short while.
 */
async function explainFailure(error, message) {
  if (error?.refusal || error instanceof RestrictedPage) return null;
  const text = String(error?.message ?? error);
  // A step the pause cut short fails with Chrome's "not attached" or a stuck tab, not with the pause.
  if (sessions[message.sessionId]?.paused && (errorFromChrome(text) || error instanceof Stuck)) return AGENT_PAUSED;
  if (!errorFromChrome(text)) return null;
  // Only a tab of the agent's own is looked at: a tab the step names that isn't, or none, gets the error as it was.
  const tabId = Number.isInteger(error?.tabId) ? error.tabId : message.params?.tabId;
  const ours = sessions[message.sessionId]?.tabIds.includes(tabId);
  const deadline = Date.now() + 1_500;
  let address;
  for (;;) {
    const tab = ours ? await chrome.tabs.get(tabId).catch(() => null) : null;
    const addresses = tab ? await addressesOf(tab) : [];
    address = addresses.find((each) => restrictedAddress(each)) ?? addresses[0];
    if (restrictedAddress(address) || tab?.status !== 'loading' || Date.now() > deadline) break;
    await sleep(100);
  }
  return explainRefusal(text, address, WHERE);
}

// ---------------------------------------------------------------- pause switch

/**
 * Commands whose result an older MCP server prints `notes` from (0.11 to 0.15): the only way a note
 * reaches an agent running one. A note on any other result goes nowhere, so it waits for one of these.
 */
const NOTED_COMMANDS = new Set(['navigate', 'click', 'hover', 'drag', 'type', 'press_key', 'handle_dialog', 'upload_files']);

/** The result with a one-time note for an old helper, in the field an older server prints. */
function noteOldHelper(sessionId, cmd, result) {
  if (toldOldHelper.has(sessionId) || !NOTED_COMMANDS.has(cmd) || !helperIsOld()) return result;
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  toldOldHelper.add(sessionId);
  return { ...result, notes: [...(Array.isArray(result.notes) ? result.notes : []), oldHelperNote(VERSION)] };
}

/**
 * Whether a paused agent shows in the panel and the badge: not one that has gone, with no tab left
 * to its name. Its pause stays in its record, so it shows again if the agent comes back.
 */
const showsAsPaused = (session) => Boolean(session.paused) && !(session.goneAt && !session.tabIds.length);

function updateBadge() {
  const missing = helper === 'missing' && !paused;
  const old = helperIsOld() && !paused;
  const agentsPaused = Object.values(sessions).filter(showsAsPaused).length;
  chrome.action.setBadgeText({ text: paused ? 'OFF' : missing || old ? '!' : agentsPaused ? String(agentsPaused) : '' });
  chrome.action.setBadgeBackgroundColor({ color: missing || old ? '#d97706' : '#6b7280' });
  const named = profile.name ? ` in “${profile.name}”` : '';
  let title = `Tabhand is on${named}.`;
  if (paused) title = `Tabhand is paused${named}.`;
  else if (missing) title = `Tabhand needs one more step: run npx tabhand setup in ${terminal}.`;
  else if (old) title = `Tabhand needs an update: its helper on this computer is older than the extension. Run npx tabhand@latest update in ${terminal}, then restart your agents.`;
  // Several profiles have Tabhand: a name tells agents which is which.
  else if (!profile.name && helper === 'standby') title += ' Name this profile so agents can tell it apart.';
  if (!paused && agentsPaused) title += ` ${agentsPaused === 1 ? 'One agent is' : `${agentsPaused} agents are`} paused.`;
  chrome.action.setTitle({ title });
}

async function setPaused(value) {
  paused = value;
  if (paused) {
    for (const session of Object.values(sessions)) {
      for (const tabId of session.tabIds) await detach(tabId);
    }
  }
  await save();
  updateBadge();
}

/**
 * Pauses or resumes one agent (a session) in this profile. Its tabs let go of the debugger, and
 * attach() keeps them off until it is resumed. The whole-profile pause is separate: resuming that
 * leaves the agents the user paused one by one paused.
 */
async function setAgentPaused(sessionId, value) {
  const session = sessions[sessionId];
  if (!session) return;
  if (value) session.paused = true;
  else delete session.paused;
  await save();
  updateBadge();
  // A tab that is attaching right now finishes first (attachNow lets go of it if it is too late).
  if (value) await Promise.all([...session.tabIds].map(async (tabId) => {
    await attaching.get(tabId)?.catch(() => {});
    await detach(tabId);
  }));
}

// ---------------------------------------------------------------- toolbar panel

/** What the toolbar panel shows: the switch, the helper, the profile's name and each agent's tabs. */
async function panelState() {
  await Promise.all([ready, profileReady, lookReady]);
  const agents = [];
  for (const [id, session] of Object.entries(sessions)) {
    const tabs = (await Promise.all(session.tabIds.map((tabId) => chrome.tabs.get(tabId).catch(() => null)))).filter(Boolean);
    // A paused agent stays listed without tabs, or it could never be resumed.
    if (!tabs.length && !showsAsPaused(session)) continue;
    // The panel names each agent for what it is, in the colors it wears in its tabs.
    agents.push({
      id,
      paused: Boolean(session.paused),
      label: session.label,
      theme: lookOf(session).theme,
      tabs: tabs.map((tab) => ({ id: tab.id, windowId: tab.windowId, url: tab.url || tab.pendingUrl || '' })),
    });
  }
  return { paused, helper, outdated: helperIsOld(), name: profile.name, version: VERSION, agents, look: chosenLook };
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  // Only the extension's own pages (the panel, also when it opens as a window), never a web page.
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(''))) return;
  if (message?.type === 'panel') {
    panelState().then(reply);
    return true;
  }
  if (message?.type === 'set-paused') {
    ready
      .then(() => setPaused(Boolean(message.paused)))
      .then(panelState)
      .then(reply);
    return true;
  }
  if (message?.type === 'set-agent-paused') {
    ready
      .then(() => setAgentPaused(String(message.sessionId), Boolean(message.paused)))
      .then(panelState)
      .then(reply);
    return true;
  }
});

// ---------------------------------------------------------------- debugger plumbing

const attached = new Set();
/** Recent problems (load timeouts, dropped debugger connections), newest last, for diagnostics. */
const issues = [];
const noteIssue = (issue) => {
  issues.push({ at: new Date().toISOString(), ...issue });
  if (issues.length > 30) issues.shift();
};
/** tabId -> main-frame load counters, used to wait for navigations (including ones a click starts) */
const loads = new Map();
/**
 * tabId -> the refs (DOM backend node ids) its snapshots handed out, and the document each belongs
 * to, to tell on a re-attach whether the page is still the same one. Chrome gives the same ids to a
 * new document's elements, so a ref from before would quietly name whatever has that id now; see
 * refTarget. Each also keeps the element's accessibility role and name, so an element the page
 * re-rendered can be found again in the same document. A ref is e123 in the page, or f1e123 in its
 * first cross-origin frame, so a frame's ids never stand for elements of the page around it.
 */
const snapshotRefs = new Map();

/**
 * tabId -> the cross-origin frames Tabhand has a debugger session in, by Chrome's child session id.
 * Such a frame is a target of its own (an OOPIF), so its document needs commands of its own. Each
 * record is { sessionId, frameId, parentId, url, loaderId, owner? }.
 */
const frameSessions = new Map();
/** tabId -> other extensions' frames in the page, by frame id. Chrome won't let Tabhand touch those. */
const foreignFrames = new Map();
/** tabId -> a frame that has gone, by frame id, so its Iframe node can say so instead of staying bare. */
const lostFrames = new Map();
/**
 * tabId -> the f1, f2, ... label a snapshot gives each frame, and the next one. A label stays with
 * its frame for the life of the page's document, so refs from two snapshots never disagree.
 */
const frameLabels = new Map();

/** Drops a tab's refs: its document changed, or it's gone. A fresh snapshot gives new ones, and a
 * fresh attach gives the frames their labels again. */
const forgetRefs = (tabId) => {
  snapshotRefs.delete(tabId);
  frameLabels.delete(tabId);
  // Notes about frames of the old document mean nothing now; the next snapshot records the new ones.
  foreignFrames.delete(tabId);
  lostFrames.delete(tabId);
};

const isForeignFrameUrl = (url) => /^(chrome|chrome-extension|devtools|edge|extension):/i.test(String(url ?? ''));
const frameParentKey = (frame) => frame?.parentId ?? '';
const topFrameId = (tabId) => loads.get(tabId)?.mainFrameId;

function frameBySession(tabId, sessionId) {
  return frameSessions.get(tabId)?.get(sessionId) ?? null;
}

function frameByFrameId(tabId, frameId) {
  for (const frame of frameSessions.get(tabId)?.values() ?? []) if (frame.frameId === frameId) return frame;
  return null;
}

/** The f1, f2, ... a snapshot calls this frame, kept for as long as the page's document. */
function frameLabel(tabId, frameId) {
  let entry = frameLabels.get(tabId);
  if (!entry) frameLabels.set(tabId, (entry = { byId: new Map(), next: 0 }));
  if (!entry.byId.has(frameId)) entry.byId.set(frameId, ++entry.next);
  return entry.byId.get(frameId);
}

/** Adds the refs an outline gives the agent to its tab's set for the document with this loader. */
function rememberRefs(tabId, loaderId, outline, frames, details) {
  let entry = snapshotRefs.get(tabId);
  if (entry?.loaderId !== loaderId) snapshotRefs.set(tabId, (entry = { loaderId, refs: new Map() }));
  for (const [, label, id] of outline.matchAll(/\[ref=(?:f(\d+))?e(\d+)\]/g)) {
    const ref = label ? `f${label}e${id}` : `e${id}`;
    const where = label ? frames?.get(Number(label)) : null;
    if (label && !where) continue;
    entry.refs.set(ref, { nodeId: Number(id), frameId: where?.frameId ?? null, loaderId: where?.loaderId ?? null, ...details.get(ref) });
  }
}

/** Drops the frame sessions of a tab (its debugger let go, or the page is gone). Labels stay, so a
 * re-attach to the same document keeps the refs working. */
function forgetFrameSessions(tabId) {
  frameSessions.delete(tabId);
  foreignFrames.delete(tabId);
}

/** Everything Tabhand knows about a tab's frames, once the tab itself is gone. */
function forgetFrameState(tabId) {
  forgetFrameSessions(tabId);
  lostFrames.delete(tabId);
  frameLabels.delete(tabId);
}

/** tabId -> last time an agent used it. Idle tabs are detached so Chrome's debugging bar goes away. */
const lastUsed = new Map();
const IDLE_DETACH_MS = 2 * 60_000;
/**
 * Tabs where another extension's frame (a password manager's autofill menu) has turned up; see
 * pastForeignFrames. They get no focus emulation: switching it on as the debugger re-attaches
 * would focus the page, and its focused field would bring the menu straight back.
 */
const quietTabs = new Set();
/** tabId -> how often the debugger has been knocked off the tab, and why, most recently */
const drops = new Map();
/** tabId -> recent automatic re-attaches, to give up on an extension that keeps coming back */
const reattaches = new Map();
/** tabId -> recent times Chrome's debugging bar closed on it, to give up on a tab that keeps losing it */
const cancels = new Map();
/** tabId -> when its page last stopped answering, even after a fresh attach (see send) */
const stuckTabs = new Map();
/** tabId -> the PDF being made for a print its page asked for, while the step waits on it */
const printing = new Map();

async function detachIdleTabs() {
  for (const tabId of attached) {
    // A tab with a dialog waiting keeps the debugger, so the answer can still reach the page.
    if (dialogs.has(tabId)) continue;
    if (Date.now() - (lastUsed.get(tabId) ?? 0) > IDLE_DETACH_MS) await detach(tabId);
  }
}

/** Steps waiting for a debugger event from a tab (see waitForEvent) */
const eventWaiters = new Set();

/** Resolves with the event's params, or null after timeoutMs. */
function waitForEvent(tabId, method, timeoutMs) {
  return new Promise((resolve) => {
    const waiter = { tabId, method, resolve };
    eventWaiters.add(waiter);
    setTimeout(() => {
      eventWaiters.delete(waiter);
      resolve(null);
    }, timeoutMs);
  });
}

/**
 * A frame of its own joined the page. Chrome auto-attached to it (Target.setAutoAttach), and a
 * cross-origin frame is a target of its own, so its document is only reachable from this session.
 * It is told to attach its own out-of-process children, since auto-attach is not recursive. Frames
 * of other extensions are left alone: Chrome refuses to let one extension debug another's.
 */
function onFrameAttached(source, { sessionId, targetInfo }) {
  const tabId = source.tabId;
  if (tabId === undefined || !sessionId || targetInfo?.type !== 'iframe') return;
  const parentId = source.sessionId;
  const frameId = targetInfo.targetId;
  if (isForeignFrameUrl(targetInfo.url)) {
    rememberForeignFrame(tabId, { frameId, url: targetInfo.url, parentId });
    return;
  }
  const known = frameSessions.get(tabId);
  for (const [id, frame] of known ?? []) if (frame.frameId === frameId && id !== sessionId) known.delete(id);
  lostFrames.get(tabId)?.delete(frameId);
  let frames = frameSessions.get(tabId);
  if (!frames) frameSessions.set(tabId, (frames = new Map()));
  const frame = { sessionId, frameId, parentId, url: targetInfo.url || '', loaderId: null, pageLoaderId: loads.get(tabId)?.loaderId };
  frames.set(sessionId, frame);
  // A cross-origin frame inside this one is only auto-attached once this session asks for it.
  send(tabId, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, { session: frame }).catch(() => {});
}

/** One of the page's frame sessions went away: the frame navigated into this process, or was removed. */
function onFrameDetached(tabId, { sessionId, targetId }) {
  const frames = frameSessions.get(tabId);
  const frame = sessionId ? frames?.get(sessionId) : null;
  if (frame) {
    for (const child of [...(frames?.values() ?? [])]) {
      if (child.parentId === sessionId) onFrameDetached(tabId, { sessionId: child.sessionId });
    }
    frames.delete(sessionId);
    // A frame that goes while its page stays is one the next snapshot can't show; say so instead
    // of leaving a bare node. If the whole page changed, its frames are not worth a note.
    if (frame.pageLoaderId === loads.get(tabId)?.loaderId) {
      let lost = lostFrames.get(tabId);
      if (!lost) lostFrames.set(tabId, (lost = new Map()));
      lost.set(frame.frameId, { ...frame, sessionId: null });
    }
    return;
  }
  if (targetId) {
    const foreign = foreignFrames.get(tabId);
    foreign?.delete(targetId);
  }
}

/** A frame's URL changed, or it was still about:blank when it joined. */
function onFrameInfoChanged(tabId, targetInfo) {
  if (targetInfo?.type !== 'iframe') return;
  const frame = frameByFrameId(tabId, targetInfo.targetId);
  if (frame) frame.url = targetInfo.url || frame.url;
  const foreign = foreignFrames.get(tabId)?.get(targetInfo.targetId);
  if (foreign) foreign.url = targetInfo.url || foreign.url;
}

function rememberForeignFrame(tabId, frame) {
  let frames = foreignFrames.get(tabId);
  if (!frames) foreignFrames.set(tabId, (frames = new Map()));
  frames.set(frame.frameId, frame);
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  // Frames of their own (OOPIFs) have sessions, and their events are not the page's; the few that
  // matter are kept here and the rest stay out of the page's own handling.
  if (method === 'Target.attachedToTarget') return onFrameAttached(source, params);
  if (method === 'Target.detachedFromTarget') return onFrameDetached(source.tabId, params);
  if (method === 'Target.targetInfoChanged') return onFrameInfoChanged(source.tabId, params?.targetInfo);
  for (const waiter of eventWaiters) {
    if (waiter.tabId === source.tabId && waiter.method === method) {
      eventWaiters.delete(waiter);
      waiter.resolve({ ...params, sessionId: source.sessionId });
    }
  }
  // A dialog in a frame blocks the whole page too, and is answered in the frame's session.
  if (method === 'Page.javascriptDialogOpening') void onDialog(source.tabId, params, source.sessionId);
  if (method === 'Page.javascriptDialogClosed') dialogs.delete(source.tabId);
  if (method === 'Page.windowOpen' && (params.url !== 'about:blank' || params.userGesture)) {
    // A window opened blank is matched by timing (see agentOpener), so it only counts after a
    // click: Chrome blocks the others anyway.
    expectedOpens.push({ openerTabId: source.tabId, url: params.url, at: Date.now() });
  }
  if (source.sessionId && frameBySession(source.tabId, source.sessionId)) return;
  // While a drag is being made (see dragFrom), Chrome hands over the drag it would start natively.
  if (method === 'Input.dragIntercepted') interceptedDrags.set(source.tabId, params.data);
  // A new page has no cursor yet: put it back where the agent left it.
  if (method === 'Page.domContentEventFired') void presentCursor(source.tabId);
  const state = loads.get(source.tabId);
  if (!state) return;
  if (method === 'Page.domContentEventFired') {
    state.interactive = state.started;
    return;
  }
  // A committed document has a loader of its own. A route change keeps the loader, and its elements.
  if (method === 'Page.frameNavigated') {
    if (params?.frame?.id !== state.mainFrameId) return;
    if (params.frame.loaderId !== state.loaderId) forgetRefs(source.tabId);
    state.loaderId = params.frame.loaderId;
    return;
  }
  if (params?.frameId !== state.mainFrameId) return;
  if (method === 'Page.frameStartedLoading') state.started++;
  else if (method === 'Page.frameStoppedLoading') state.stopped = state.started;
  else if (method === 'Page.navigatedWithinDocument') state.sameDocument++;
});

chrome.debugger.onDetach.addListener(onDebuggerDetach);

/** Chrome has let go of a tab's debugger, for the given reason. */
// A tab of a session the user paused is let go of on purpose: a drop there is not to be undone.
const isLiveAgentTab = (tabId) => {
  const owner = sessionOfTab(tabId);
  return Boolean(owner) && !owner.paused;
};

function onDebuggerDetach(source, reason) {
  const { tabId } = source;
  if (tabId === undefined) return;
  noteIssue({ kind: 'detached', tabId, reason });
  drops.set(tabId, { count: (drops.get(tabId)?.count ?? 0) + 1, reason });
  attached.delete(tabId);
  loads.delete(tabId);
  cursorWorlds.delete(tabId);
  forgetFrameSessions(tabId);
  if (reason === 'canceled_by_user') {
    // Chrome takes its debugging bar away on its own too, such as when another Chrome profile
    // attaches Tabhand to a tab, so this is not a stop button: let go of the tab and take it back
    // at its next step. Pause in the panel is the one stop button.
    cancels.set(tabId, [...(cancels.get(tabId) ?? []), Date.now()]);
    void removeCursorWithoutDebugger(tabId);
  } else if (reason === 'target_closed' && isLiveAgentTab(tabId) && !tooManyReattaches(tabId)) {
    // Noted at once, as a step waiting on the drop (see send) attaches as soon as it hears of it.
    quietTabs.add(tabId);
    reattaches.get(tabId).push(Date.now());
    void reattachAfterDrop(tabId);
  }
}

/**
 * The tab is still the agent's, so another extension's frame most likely turned up (see
 * pastForeignFrames). Get straight back on, so a page load or step in progress can finish. Not on a
 * page Chrome keeps every extension off: Chrome drops the debugger the moment a tab lands there,
 * and every attach after that fails, which only hides why (see restricted-pages.js).
 */
async function reattachAfterDrop(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || (await restrictedPageOf(tab))) return;
  attach(tabId).catch(() => {});
}

// ---------------------------------------------------------------- dialogs

/** tabId -> a confirm or prompt dialog waiting for the agent's answer (see handle_dialog) */
const dialogs = new Map();
/** tabId -> dialogs Tabhand closed itself, reported with the tab's next result */
const dialogNotes = new Map();
/** tabId -> notes about the step running now (a ref found again after a re-render), with its result */
const stepNotes = new Map();
/** Steps waiting to hear that their tab opened a dialog (see withDialogs) */
const dialogWaiters = new Set();

/** Adds a note for the agent to the step's result. */
function noteStep(tabId, note) {
  stepNotes.set(tabId, [...(stepNotes.get(tabId) ?? []), note]);
}

/**
 * A dialog blocks its page, and every step in it, until it's answered. An alert only informs, and
 * leaving a page is what the agent asked for, so those are closed right away. A confirm or a prompt
 * is the agent's call: the step that opened it returns, and the agent answers with handle_dialog.
 */
async function onDialog(tabId, { type, message, defaultPrompt }, sessionId = null) {
  if (!sessionOfTab(tabId)) return;
  const text = String(message ?? '').slice(0, 500);
  const session = sessionId ? frameBySession(tabId, sessionId) : null;
  if (type === 'alert' || type === 'beforeunload') {
    const note = type === 'alert' ? `The page showed an alert, which Tabhand closed: "${text}"` : 'The page asked whether to leave it, and Tabhand left.';
    dialogNotes.set(tabId, [...(dialogNotes.get(tabId) ?? []), note]);
    await sendNow(tabId, 'Page.handleJavaScriptDialog', { accept: true }, WATCHDOG_MS, session).catch(() => {});
    return;
  }
  if (!helperAnswersDialogs) {
    // An older helper has no way to pass the question on to the agent: answer Cancel and say so.
    const note = `The page asked "${text}" in a ${type} dialog, and Tabhand answered Cancel. Run \`npx tabhand@latest update\` to let agents answer dialogs.`;
    dialogNotes.set(tabId, [...(dialogNotes.get(tabId) ?? []), note]);
    await sendNow(tabId, 'Page.handleJavaScriptDialog', { accept: false }, WATCHDOG_MS, session).catch(() => {});
    return;
  }
  dialogs.set(tabId, { type, message: text, defaultPrompt: String(defaultPrompt ?? ''), sessionId: session?.sessionId ?? null });
  for (const waiter of dialogWaiters) if (waiter.tabId === tabId) waiter.resolve();
}

const dialogQuestion = (dialog) =>
  `The page is waiting for an answer to a ${dialog.type} dialog: "${dialog.message}". Answer it with browser_handle_dialog first.`;

/** Steps whose results can tell the agent about a dialog; the others stop with the question. */
const REPORTS_DIALOGS = new Set(['click', 'hover', 'drag', 'type', 'paste', 'press_key', 'navigate', 'upload_files']);

/** Runs a step in an agent's tab. If the page opens a confirm or prompt meanwhile, returns with it
 * instead of waiting on the blocked page. */
async function withDialogs(sessionId, tabId, cmd, run) {
  if (!sessions[sessionId]?.tabIds.includes(tabId)) return run();
  const waiting = dialogs.get(tabId);
  if (waiting) throw new Error(dialogQuestion(waiting));
  stepNotes.delete(tabId);
  let waiter;
  const opened = new Promise((resolve) => dialogWaiters.add((waiter = { tabId, resolve })));
  try {
    const step = run();
    const outcome = await Promise.race([step.then((value) => ({ value })), opened.then(() => null)]);
    if (outcome) return withNotes(tabId, outcome.value);
    step.catch(() => {});
    if (!REPORTS_DIALOGS.has(cmd)) throw new Error(dialogQuestion(dialogs.get(tabId)));
    return withNotes(tabId, { ...(await describe(tabId)), dialog: dialogs.get(tabId), opened: await takeOpened(tabId) });
  } finally {
    dialogWaiters.delete(waiter);
  }
}

function withNotes(tabId, result) {
  const notes = [...(dialogNotes.get(tabId) ?? []), ...(stepNotes.get(tabId) ?? [])];
  dialogNotes.delete(tabId);
  stepNotes.delete(tabId);
  return notes.length && result && typeof result === 'object' ? { ...result, notes: [...(result.notes ?? []), ...notes] } : result;
}

// ---------------------------------------------------------------- tabs that pages open

/** windowId -> recently active tabs, newest last, so a stolen activation can be handed back */
const activeHistory = new Map();
/** The Chrome window that had focus before the current one (WINDOW_ID_NONE: another app had it). */
let focusedWindow = chrome.windows.WINDOW_ID_NONE;
let previousFocusedWindow = chrome.windows.WINDOW_ID_NONE;
/** Windows agent tabs asked for (Page.windowOpen, or a link Tabhand opens), each with its URL,
 * waiting to be matched with the tab Chrome creates */
const expectedOpens = [];
/** opener tabId -> tabs it opened since the agent last asked, reported with the next result */
const openedBy = new Map();
const OPEN_MATCH_MS = 3_000;
const BLANK_MATCH_MS = 1_000;

const sessionEntryOfTab = (tabId) => Object.entries(sessions).find(([, session]) => session.tabIds.includes(tabId));
const sessionOfTab = (tabId) => sessionEntryOfTab(tabId)?.[1];

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  if (cursorPresent(tabId)) inCursorWorld(tabId, { action: 'greet' }).catch(() => {});
  const history = (activeHistory.get(windowId) ?? []).filter((id) => id !== tabId);
  history.push(tabId);
  activeHistory.set(windowId, history.slice(-10));
});

/** Notes which tab the user has open in a window, so it can be handed back if a page steals it. */
async function rememberUserTab(windowId) {
  try {
    const [active] = await chrome.tabs.query({ active: true, windowId });
    if (!active || sessionOfTab(active.id)) return;
    const history = (activeHistory.get(windowId) ?? []).filter((id) => id !== active.id);
    history.push(active.id);
    activeHistory.set(windowId, history.slice(-10));
  } catch {}
}

chrome.windows.onFocusChanged.addListener((windowId) => {
  previousFocusedWindow = focusedWindow;
  focusedWindow = windowId;
});

/**
 * The URL a new tab opened with. The debugger's list of targets has it for every tab within a few
 * milliseconds, about:blank and chrome://newtab/ included (the tabs API hides those), and keeps it
 * until the tab's first page loads.
 */
async function openingUrl(tabId) {
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    const target = (await chrome.debugger.getTargets()).find((target) => target.tabId === tabId);
    if (target?.url) return target.url;
    await sleep(25);
  }
  return '';
}

/**
 * Which agent tab opened this new tab, if any: only one whose page just asked for a window with this
 * very URL. Nothing else tells the agent's new tabs from the user's. Chrome's openerTabId names
 * whichever tab was in front, and a popup Chrome blocks is still announced, with no tab to follow.
 * When in doubt, the tab stays the user's.
 */
async function agentOpener(tab) {
  const now = Date.now();
  while (expectedOpens.length && now - expectedOpens[0].at > OPEN_MATCH_MS) expectedOpens.shift();
  if (!expectedOpens.length) return undefined;
  const url = await openingUrl(tab.id);
  // A tab Tabhand opened itself (open_tab) already has its session.
  if (sessionOfTab(tab.id)) return undefined;
  let index = expectedOpens.findIndex((expected) => expected.url === url);
  // A window opened blank can be on its way to the page it was opened for already. It still has to
  // follow at once, and a page has to have opened it: a tab the user opens from the address bar or
  // a bookmark has its URL from the start.
  if (index < 0 && !tab.pendingUrl && /^https?:/.test(url)) {
    index = expectedOpens.findIndex((expected) => expected.url === 'about:blank' && now - expected.at < BLANK_MATCH_MS);
  }
  if (index < 0) return undefined;
  const [expected] = expectedOpens.splice(index, 1);
  return sessionOfTab(expected.openerTabId) ? expected.openerTabId : undefined;
}

// Links, window.open() and popups from an agent's tab belong to that agent: they join its tab
// group, and they must never take the user's place.
chrome.tabs.onCreated.addListener(async (tab) => {
  await ready;
  const openerTabId = await agentOpener(tab);
  if (openerTabId === undefined) return;
  // Chrome may have just come to the front for this tab or popup; the helper gives the front back.
  port?.postMessage({ type: 'opened' });
  const session = sessionOfTab(openerTabId);
  session.tabIds.push(tab.id);
  lastUsed.set(tab.id, Date.now());
  openedBy.set(openerTabId, [...(openedBy.get(openerTabId) ?? []), tab.id]);
  chrome.tabs.update(tab.id, { muted: true }).catch(() => {});
  await save();
  try {
    const window = await chrome.windows.get(tab.windowId);
    if (window.type === 'normal') {
      if (tab.active) {
        // Hand the window back to the tab the user had before this one appeared.
        const previous = (activeHistory.get(tab.windowId) ?? []).filter((id) => id !== tab.id && !sessionOfTab(id)).at(-1);
        if (previous !== undefined) await chrome.tabs.update(previous, { active: true });
      }
      await addToGroup(session, tab.id, tab.windowId);
      await save();
    } else {
      // A popup window. If it took focus from a window the user was in, give it back. If the user
      // was in another app, leave Chrome alone: focusing a window would bring Chrome forward (the
      // helper gives that app the front back instead).
      if (userInChrome.value === false && Date.now() - userInChrome.at < 10_000) return;
      await sleep(250);
      const userWindow = focusedWindow === tab.windowId ? previousFocusedWindow : chrome.windows.WINDOW_ID_NONE;
      if (userWindow !== chrome.windows.WINDOW_ID_NONE) await chrome.windows.update(userWindow, { focused: true });
    }
  } catch {}
});

/** Tabs the page opened since the last call, for the agent to know about. */
async function takeOpened(tabId) {
  const opened = openedBy.get(tabId) ?? [];
  openedBy.delete(tabId);
  const described = [];
  for (const id of opened) {
    try {
      const tab = await chrome.tabs.get(id);
      described.push({ tabId: id, url: tab.url || tab.pendingUrl || '', title: tab.title ?? '' });
    } catch {}
  }
  return described;
}

chrome.tabs.onRemoved.addListener((tabId) => forgetTab(tabId));

/** Drops everything Tabhand knows about a tab, once it's gone. */
async function forgetTab(tabId) {
  dialogs.delete(tabId);
  dialogNotes.delete(tabId);
  stepNotes.delete(tabId);
  attached.delete(tabId);
  quietTabs.delete(tabId);
  drops.delete(tabId);
  cancels.delete(tabId);
  stuckTabs.delete(tabId);
  printing.delete(tabId);
  cursorPos.delete(tabId);
  badged.delete(tabId);
  forgetRefs(tabId);
  forgetFrameState(tabId);
  await ready;
  let changed = false;
  for (const session of Object.values(sessions)) {
    const index = session.tabIds.indexOf(tabId);
    if (index >= 0) {
      session.tabIds.splice(index, 1);
      changed = true;
    }
  }
  if (changed) {
    await save();
    updateBadge();
  }
}

/**
 * How long Chrome may take to answer one debugger call before its tab counts as not answering. A
 * page whose script never yields, or that Chrome took for its print window, never answers: Chrome
 * holds the command until it does. Every other page answers a call in milliseconds.
 */
const WATCHDOG_MS = 20_000;
/** How long a step waits, on a tab that was stuck, to see whether it answers again. */
const STUCK_PROBE_MS = 3_000;
/** How long setting up a tab's debugger may take: a page that never yields holds that up too. */
const ATTACH_MS = 5_000;
/** A command a page never answered (see sendNow). */
class Hung extends Error {
  constructor() {
    super('Chrome did not answer this call in time.');
  }
}

/** Chrome's answer, or null once ms pass. The command stays with Chrome, which drops it with the tab. */
function answeredWithin(work, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(null), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Sends a debugger command, getting past other extensions' frames (see pastForeignFrames). patient:
 * the command may take as long as the page's own work does (a navigation, a big upload). session:
 * a cross-origin frame's own session, for a command about the document inside it.
 */
async function send(tabId, method, params = {}, { patient = false, session = null } = {}) {
  // A tab that stopped answering gets one short try on every step, so a page that recovered works
  // again, and one that's still stuck costs seconds instead of the whole watchdog.
  if (stuckTabs.has(tabId)) await probeTab(tabId);
  const dropsBefore = drops.get(tabId)?.count ?? 0;
  try {
    return await sendNow(tabId, method, params, patient ? 0 : WATCHDOG_MS, session);
  } catch (error) {
    if (error instanceof Hung) return retryStuck(tabId, method, params, session);
    // The debugger got knocked off mid-step: a password manager's menu appeared, most likely
    // because the step before focused a text field. Get back on, then send the command again if
    // it never went out or is harmless to repeat.
    const unsent = String(error?.message ?? error).includes('is not attached');
    if (!unsent && !looksDetached(error)) throw error;
    // The detach event can still be on its way, and until it's handled, attach() thinks it's attached.
    const drop = await dropAfter(tabId, dropsBefore);
    if (drop?.reason === 'canceled_by_user') throw new Canceled();
    if (drop?.reason !== 'target_closed' || !sessionOfTab(tabId) || tooManyReattaches(tabId)) throw error;
    // Chrome also drops the debugger when the step takes the tab to a page it keeps extensions off.
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    const restricted = tab && (await restrictedPageOf(tab));
    if (restricted) throw new RestrictedPage(restricted);
    await attach(tabId);
    if (!unsent && !repeatable(method, params)) throw new Interrupted();
    return sendNow(tabId, method, params, WATCHDOG_MS, session);
  }
}

const sendNow = async (tabId, method, params, ms = WATCHDOG_MS, session = null) => {
  const target = session ? { tabId, sessionId: session.sessionId } : { tabId };
  const work = pastForeignFrames(tabId, () => chrome.debugger.sendCommand(target, method, params));
  if (!ms) return work;
  const answer = await answeredWithin(work, ms);
  if (answer === null) throw new Hung();
  return answer;
};

/** Whether a tab that was stuck answers again: a cheap call on its page, within seconds. */
async function probeTab(tabId) {
  if (!(await answersQuickly(tabId))) throw new Stuck();
  stuckTabs.delete(tabId);
}

/** The page's answer to a cheap call, or false once ms pass: a page that never yields doesn't answer it. */
async function answersQuickly(tabId, ms = STUCK_PROBE_MS) {
  try {
    await sendNow(tabId, 'Runtime.evaluate', { expression: '1', returnByValue: true }, ms);
    return true;
  } catch {
    return false;
  }
}

/**
 * A step's first look at its tab: a page that never yields doesn't answer this either. The first
 * time, a fresh attachment is tried, which also frees a debugger wedged on the page. A page whose
 * navigation is still waiting for its server doesn't answer either: that is loading, not stuck.
 */
async function waitForAnswer(tabId, { loading = false } = {}) {
  // A page waiting for the agent to answer a dialog is blocked on purpose, not stuck.
  if (loading || dialogs.has(tabId)) return;
  if (await answersQuickly(tabId)) {
    // Back after being stuck, with the setup its attach couldn't finish: set it up afresh.
    if (stuckTabs.delete(tabId) && !loads.has(tabId)) {
      await detach(tabId, { keepCursor: true });
      await attach(tabId);
    }
    return;
  }
  if (!stuckTabs.has(tabId)) {
    noteIssue({ kind: 'stuck', tabId, method: 'check' });
    await detach(tabId, { keepCursor: true });
    await attach(tabId);
    if (await answersQuickly(tabId)) {
      stuckTabs.delete(tabId);
      return;
    }
  }
  stuckTabs.set(tabId, Date.now());
  throw new Stuck();
}

/** A step whose page stopped answering: a fresh attachment gets past it, and the step runs once more. */
async function retryStuck(tabId, method, params, session = null) {
  noteIssue({ kind: 'stuck', tabId, method });
  // With the cursor left where it is: talking to the page to fade it out is what hangs here.
  await detach(tabId, { keepCursor: true });
  await attach(tabId);
  if (!repeatable(method, params)) throw new Interrupted();
  try {
    const answer = await sendNow(tabId, method, params, STUCK_PROBE_MS, session);
    stuckTabs.delete(tabId);
    return answer;
  } catch (error) {
    if (!(error instanceof Hung)) throw error;
    stuckTabs.set(tabId, Date.now());
    throw new Stuck();
  }
}

/** A tab whose page never answers, even after a fresh attachment. */
class Stuck extends Error {
  constructor() {
    super(
      "This tab is stuck and isn't answering (it may be busy with a page that never finishes). Close it with browser_close_tab and open the page in a new tab.",
    );
  }
}

/** True for the errors Chrome gives once it has let go of a tab's debugger. */
function looksDetached(error) {
  const message = String(error?.message ?? error);
  return message.includes('is not attached') || message.includes('Detached while handling command');
}

/** Waits for the drop behind a failed command and returns it, if it arrives. */
async function dropAfter(tabId, count) {
  await waitUntil(() => (drops.get(tabId)?.count ?? 0) > count || !attached.has(tabId), 2_000);
  const drop = drops.get(tabId);
  return (drop?.count ?? 0) > count ? drop : null;
}

/** A step cut short because Chrome's debugging bar closed; see onDetach. */
class Canceled extends Error {
  constructor() {
    super(
      "Chrome's debugging bar was closed, so Tabhand let go of this tab. If the user closed it, ask them before you carry on; otherwise just try again.",
    );
  }
}

/**
 * What an agent hears when the user paused it from the toolbar panel: this agent, not Tabhand. It
 * must not start the way the whole-profile pause does ("The user paused Tabhand"): the bridge reads
 * that to move work to another Chrome profile (see PAUSED in host.mjs), and a paused agent must not
 * get round its pause that way.
 */
const AGENT_PAUSED = "The user paused this agent in Tabhand. Ask them to open Tabhand's panel in Chrome's toolbar and press Resume next to it.";
class AgentPaused extends Error {
  constructor() {
    super(AGENT_PAUSED);
  }
}

/** The tab is on a page Chrome keeps every extension off; the message says so and what to do. */
class RestrictedPage extends Error {
  constructor(page) {
    super(restrictedPageMessage(page));
  }
}

/** Where this runs, for what counts as a page the browser keeps extensions off (see restricted-pages.js). */
const WHERE = { ownId: chrome.runtime.id, edge: /\bEdg\//.test(navigator.userAgent) };

/** What an address is, if it's a page the browser keeps extensions off. Tabhand's own pages are fine. */
const restrictedAddress = (address) => restrictedPage(address, WHERE);

/**
 * The addresses a tab is on or heading to. Chrome hides a tab's address from an extension that has
 * no permission for it, and chrome:// pages are outside <all_urls>, so there the debugger's own list
 * of targets, which names every page, says where the tab is.
 */
async function addressesOf(tab) {
  const addresses = [tab.url, tab.pendingUrl];
  // A tab on its way to one of those pages still shows the page it left, and no pending address.
  if (!tab.url || (tab.status === 'loading' && !tab.pendingUrl)) {
    const targets = await chrome.debugger.getTargets().catch(() => []);
    addresses.push(targets.find((target) => target.tabId === tab.id && target.type === 'page')?.url);
  }
  return addresses.filter(Boolean);
}

/** The page Chrome keeps extensions off that a tab is on or heading to, if it is on one. */
async function restrictedPageOf(tab) {
  for (const address of await addressesOf(tab)) {
    const page = restrictedAddress(address);
    if (page) return page;
  }
  return null;
}

/** A step cut short by another extension's frame; it may or may not have gone through. */
class Interrupted extends Error {
  constructor() {
    super(
      "A password manager's autofill menu (another extension) interrupted this step, so it may or may not have gone through. Take a new snapshot to check.",
    );
  }
}

/** False for commands that would do something twice if they had already gone through once. */
function repeatable(method, params) {
  if (method === 'Input.dispatchMouseEvent') return params.type !== 'mousePressed';
  if (method === 'Input.dispatchKeyEvent') return params.type === 'keyUp';
  return method !== 'Input.insertText' && method !== 'Page.navigate';
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(condition, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) return false;
    await sleep(100);
  }
  return true;
}

/** tabId -> attach in progress, so a step and an automatic re-attach don't trip over each other */
const attaching = new Map();

async function attach(tabId) {
  // Every way back onto a tab goes through here, so one check keeps a paused agent's tabs off.
  if (sessionOfTab(tabId)?.paused) throw new AgentPaused();
  if (attached.has(tabId)) return;
  if (tooManyCancels(tabId)) {
    throw new Error(
      `Chrome's debugging bar keeps closing on tab ${tabId}, so Tabhand stopped taking it back. Ask the user whether they closed it; if they didn't, try again in a minute.`,
    );
  }
  if (!attaching.has(tabId)) attaching.set(tabId, attachNow(tabId).finally(() => attaching.delete(tabId)));
  return attaching.get(tabId);
}

async function attachNow(tabId) {
  const dropsBefore = drops.get(tabId)?.count ?? 0;
  try {
    await pastForeignFrames(tabId, () => chrome.debugger.attach({ tabId }, '1.3'));
  } catch (error) {
    if (!String(error?.message ?? error).includes('Another debugger is already attached')) throw error;
  }
  attached.add(tabId);
  // The user may have paused the agent while this attached.
  if (sessionOfTab(tabId)?.paused) {
    attached.delete(tabId);
    await chrome.debugger.detach({ tabId }).catch(() => {});
    throw new AgentPaused();
  }
  try {
    // sendNow, not send: send recovers from drops by attaching, which would wait on this.
    await sendNow(tabId, 'Page.enable', {}, ATTACH_MS);
    // A cross-origin frame is a target of its own, so its content only exists in a child session.
    // Chrome attaches them as they join, and each frame is told to attach its own children.
    forgetFrameSessions(tabId);
    await sendNow(tabId, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, ATTACH_MS);
    // A page in an agent's tab never gets Chrome's print window, which would freeze the tab.
    await installPrint(tabId);
    const { frameTree } = await sendNow(tabId, 'Page.getFrameTree', {}, ATTACH_MS);
    const loaderId = frameTree.frame.loaderId;
    // Off the tab, a navigation can go unseen. The loader says whether this is another document now:
    // refs for the last one would act on the wrong elements, so they go. A missing loader clears too.
    const refs = snapshotRefs.get(tabId);
    if (refs && (!loaderId || refs.loaderId !== loaderId)) forgetRefs(tabId);
    loads.set(tabId, {
      mainFrameId: frameTree.frame.id,
      loaderId,
      started: 0,
      stopped: 0,
      interactive: 0,
      sameDocument: 0,
    });
    // Frames that attached before the loader was known still belong to this document.
    for (const frame of frameSessions.get(tabId)?.values() ?? []) frame.pageLoaderId ??= loaderId;
    // Pages behave as if focused and keep rendering while the tab stays in the background (except in
    // quiet tabs, see there).
    if (!quietTabs.has(tabId)) await sendNow(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true }, ATTACH_MS);
  } catch (error) {
    if (error instanceof Hung) {
      // The debugger is on, but this page won't answer its setup either. Its calls then fail in
      // seconds until it answers again (see waitForAnswer), which sets it up afresh.
      stuckTabs.set(tabId, Date.now());
      throw new Stuck();
    }
    // Only a detach leaves a drop behind; any other error (another extension's frame, say) is the
    // answer, and waiting on a drop would hold it up for nothing.
    if (!looksDetached(error)) throw error;
    const drop = await dropAfter(tabId, dropsBefore);
    if (drop) attached.delete(tabId);
    if (drop?.reason === 'canceled_by_user') throw new Canceled();
    throw error;
  }
}

/**
 * Attaches to a tab Tabhand has just opened. Chrome can take its debugging bar away the moment a tab
 * in another profile attaches (see onDebuggerDetach), so one more try gets it back; a bar that
 * stays down closes the tab, since the agent would have no id to name it by.
 */
async function attachForOpen(tabId) {
  try {
    await attach(tabId);
  } catch (error) {
    if (!(error instanceof Canceled)) {
      await closeUnopened(tabId);
      throw error;
    }
    try {
      await attach(tabId);
    } catch (again) {
      await closeUnopened(tabId);
      if (!(again instanceof Canceled)) throw again;
      throw new Error(
        `Tab ${tabId} could not be opened: Chrome's debugging bar kept closing while Tabhand attached to it, so the tab was closed. Ask the user whether they closed it, then try again.`,
      );
    }
  }
}

/** True once Chrome's debugging bar keeps closing on a tab: time to stop taking it back. */
function tooManyCancels(tabId) {
  const recent = (cancels.get(tabId) ?? []).filter((at) => Date.now() - at < 30_000);
  cancels.set(tabId, recent);
  return recent.length > 5;
}

/** True once another extension keeps knocking the debugger off a tab: time to give up on it. */
function tooManyReattaches(tabId) {
  const recent = (reattaches.get(tabId) ?? []).filter((at) => Date.now() - at < 30_000);
  reattaches.set(tabId, recent);
  return recent.length > 5;
}

/**
 * Chrome refuses every debugger call on a page that shows another extension's frame, such as a
 * password manager's autofill menu, and knocks the debugger off when one starts loading (see
 * onDetach). Agent tabs can do without those frames: take them out and try again.
 */
async function pastForeignFrames(tabId, call) {
  let extensions;
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (error) {
      if (!String(error?.message ?? error).includes('different extension')) throw error;
      if (attempt === 4) {
        const which = extensions?.length ? ` (${extensions.join(', ')})` : '';
        throw new Error(
          `Another extension${which} shows its own frame in this page, and Chrome won't let Tabhand control a page while it does. Ask the user to turn that extension off for this site.`,
        );
      }
      if (!extensions) {
        // The tab itself on another extension's page is no frame to remove: it can't be controlled at all.
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        const restricted = tab && (await restrictedPageOf(tab));
        if (restricted) throw new RestrictedPage(restricted);
        quietTabs.add(tabId);
        extensions = await removeForeignFrames(tabId);
        noteIssue({ kind: 'foreign-frames', tabId, extensions });
      } else {
        // A removed frame can take a moment to go away, and the extension may have added another.
        await sleep(150);
        await removeForeignFrames(tabId);
      }
    }
  }
}

/** Removes other extensions' frames from every frame of a page; returns those extensions' ids. */
async function removeForeignFrames(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      args: [chrome.runtime.id],
      func: (ownId) => {
        const ids = new Set();
        // Runs as a content script, which (unlike the debugger) can see into closed shadow roots,
        // where password managers keep their menus.
        const visit = (root) => {
          for (const element of root.querySelectorAll('*')) {
            const id = /^chrome-extension:\/\/([a-p]{32})/.exec(element.src || element.data || '')?.[1];
            if (id && id !== ownId && /^(IFRAME|FRAME|EMBED|OBJECT)$/.test(element.tagName)) {
              ids.add(id);
              element.remove();
              continue;
            }
            // Only HTML elements can host shadow roots; asking about an SVG element throws.
            const shadow = element instanceof HTMLElement ? chrome.dom?.openOrClosedShadowRoot?.(element) : null;
            if (shadow) visit(shadow);
          }
        };
        visit(document);
        return [...ids];
      },
    });
    return [...new Set(results.flatMap((frame) => frame.result ?? []))];
  } catch {
    return [];
  }
}

/** Lets go of a tab. The cursor fades out first, unless the tab is about to close anyway. */
async function detach(tabId, { keepCursor = false } = {}) {
  if (!attached.has(tabId)) {
    if (!keepCursor) await removeCursorWithoutDebugger(tabId);
    return;
  }
  if (!keepCursor) await dismissCursor(tabId);
  attached.delete(tabId);
  loads.delete(tabId);
  cursorWorlds.delete(tabId);
  forgetFrameSessions(tabId);
  try {
    await pastForeignFrames(tabId, () => chrome.debugger.detach({ tabId }));
  } catch {}
}

// ---------------------------------------------------------------- printing

/**
 * A page that calls window.print() gets Chrome's print window, which takes the tab and freezes it
 * until someone closes the window. In an agent's tab the call comes here instead: Tabhand makes the
 * PDF itself, the host saves it, and the agent hears where. Only tabs Tabhand is attached to have
 * the override, so the user's own tabs print as they always did.
 *
 * The page says it printed through a counter, not a console message: see installPrint for why the
 * Runtime domain stays off.
 */
const PRINT_KEY = `tabhand_print_${crypto.randomUUID().replaceAll('-', '')}`;
const PRINT_SECRET = crypto.randomUUID();

/**
 * Runs in the page: print() counts the calls, for Tabhand to read after a step (see takePrint).
 *
 * The counter is held in this closure, behind one non-enumerable symbol on print itself, so no new
 * global turns up for a page (or an anti-bot script) to notice. print is a Proxy over Chrome's own
 * function, which keeps the name, the length and the native source that print.toString() reports.
 */
function tabhandPrint({ key, secret }) {
  const page = window;
  const native = page.print;
  if (typeof native !== 'function') return;
  const mark = Symbol.for(key);
  if (Object.prototype.hasOwnProperty.call(native, mark)) return;
  let asked = 0;
  Object.defineProperty(native, mark, {
    value: (given) => {
      if (given !== secret) return false;
      const printed = asked > 0;
      asked = 0;
      return printed;
    },
    enumerable: false,
    configurable: true,
  });
  page.print = new Proxy(native, {
    apply() {
      asked++;
    },
  });
}
const PRINT_SOURCE = `(${tabhandPrint})(${JSON.stringify({ key: PRINT_KEY, secret: PRINT_SECRET })})`;
/** How long making the PDF of a long page may take, before Tabhand gives up on it. */
const PRINT_MS = 60_000;
/** How long a step waits for that PDF, so its result can name the file. */
const PRINT_WAIT_MS = 15_000;
/** How long reading the page's print count may take: a page mid-navigation never answers quickly. */
const PRINT_CHECK_MS = 1_000;
/** Native messaging carries a message from here up to 64 MB; no PDF is worth more of it. */
const MAX_PRINT_CHARS = 40 * 1024 * 1024;

/**
 * Makes print() count its calls, in the page there now and in every one after it.
 *
 * Runtime.enable is deliberately never sent: it is the clearest sign of automation that anti-bot
 * scripts check for, and it makes Chrome serialise console arguments, which runs the traps they
 * plant there. Page.addScriptToEvaluateOnNewDocument and Runtime.evaluate need no domain on, so a
 * print is read back with one evaluate instead (see takePrint).
 */
async function installPrint(tabId) {
  await sendNow(tabId, 'Page.addScriptToEvaluateOnNewDocument', { source: PRINT_SOURCE }, ATTACH_MS);
  // A document that was already there when Tabhand attached gets the override too.
  await sendNow(tabId, 'Runtime.evaluate', { expression: PRINT_SOURCE }, ATTACH_MS);
}

/** Whether the page asked to print since the last check, clearing the count: one cheap call. */
async function takePrint(tabId) {
  const expression = `window.print?.[Symbol.for(${JSON.stringify(PRINT_KEY)})]?.(${JSON.stringify(PRINT_SECRET)}) === true`;
  try {
    const { result } = await sendNow(tabId, 'Runtime.evaluate', { expression, returnByValue: true }, PRINT_CHECK_MS);
    return result?.value === true;
  } catch {
    return false;
  }
}

/** A step may have made the page print: makes the PDF, for the result to name. */
async function notePrintAsked(tabId) {
  if (!attached.has(tabId)) return;
  // A page still coming in can't be read yet, and asking would only hold its step's answer up.
  const state = loads.get(tabId);
  if (state && state.started > state.stopped) return;
  if (await takePrint(tabId)) void printTab(tabId);
}

/** The page asked to print: makes the PDF and hands it to the host, which saves it. */
async function printTab(tabId) {
  if (!sessionOfTab(tabId) || printing.has(tabId)) return;
  const making = (async () => {
    try {
      // The agent's pointer is Tabhand's, not the page's, so it stays out of the user's PDF.
      await setCursorHidden(tabId, true);
      let data;
      try {
        ({ data } = await sendNow(tabId, 'Page.printToPDF', { printBackground: true, preferCSSPageSize: true }, PRINT_MS));
      } finally {
        await setCursorHidden(tabId, false);
      }
      if (!data || data.length > MAX_PRINT_CHARS) return;
      const title = await chrome.tabs.get(tabId).then((tab) => tab.title ?? '', () => '');
      port?.postMessage({ type: 'print', tabId, title, data });
    } catch (error) {
      noteIssue({ kind: 'print', tabId, error: String(error?.message ?? error) });
    }
  })();
  printing.set(tabId, making);
  try {
    await making;
  } finally {
    printing.delete(tabId);
  }
}

// ---------------------------------------------------------------- agent cursor

const CURSOR_SOURCE = tabhandCursor.toString();
/** tabId -> isolated world running the cursor overlay, tied to the current main-frame document */
const cursorWorlds = new Map();

const BADGE_SOURCE = tabhandBadge.toString();
const inCursorWorld = (tabId, options) => inWorld(tabId, CURSOR_SOURCE, options);

/** Runs one of our page functions in the tab's isolated world (made once per document). */
async function inWorld(tabId, source, options) {
  const expression = `(${source})(${JSON.stringify(options)})`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const state = loads.get(tabId);
    if (!state) return;
    let world = cursorWorlds.get(tabId);
    if (!world || world.started !== state.started) {
      const { executionContextId } = await send(tabId, 'Page.createIsolatedWorld', {
        frameId: state.mainFrameId,
        worldName: 'tabhand',
      });
      world = { contextId: executionContextId, started: state.started };
      cursorWorlds.set(tabId, world);
    }
    try {
      const response = await send(tabId, 'Runtime.evaluate', { expression, contextId: world.contextId, awaitPromise: true });
      if (response.exceptionDetails) throw new Error(response.exceptionDetails.text);
      return;
    } catch (error) {
      cursorWorlds.delete(tabId);
      if (attempt === 1) throw error;
    }
  }
}

/** True when the user can see the tab, which is the only time the cursor animates. */
async function watched(tabId) {
  try {
    return (await chrome.tabs.get(tabId)).active;
  } catch {
    return false;
  }
}

/** tabId -> where the agent's cursor last was, so it can sit there across page loads */
const cursorPos = new Map();

const cursorPresent = (tabId) => {
  const world = cursorWorlds.get(tabId);
  return Boolean(world) && attached.has(tabId) && world.started === loads.get(tabId)?.started;
};

/** Shows the cursor sitting where the agent left it (or a little right of center). Cosmetic. */
async function presentCursor(tabId, { greet = false } = {}) {
  const session = sessionOfTab(tabId);
  if (!session || !attached.has(tabId)) return;
  try {
    let position = cursorPos.get(tabId);
    if (!position) {
      const { cssVisualViewport: viewport } = await send(tabId, 'Page.getLayoutMetrics');
      position = { x: Math.round(viewport.clientWidth * 0.6), y: Math.round(viewport.clientHeight * 0.55) };
      cursorPos.set(tabId, position);
    }
    await inCursorWorld(tabId, {
      action: 'move',
      ...position,
      click: false,
      animate: false,
      greet: greet && (await watched(tabId)),
      label: lookOf(session).label,
      theme: themeOf(session),
    });
  } catch {}
  if (badged.get(tabId) !== loads.get(tabId)?.started) void applyBadge(tabId);
}

// ---------------------------------------------------------------- tab badge

/** tabId -> the document (load count) whose icon currently carries the badge */
const badged = new Map();
/** Marks the tab's icon with the agent's arrow while the agent works there. Cosmetic: never fails. */
async function applyBadge(tabId) {
  const session = sessionOfTab(tabId);
  if (!session || !attached.has(tabId)) return;
  const page = loads.get(tabId)?.started;
  try {
    await inWorld(tabId, BADGE_SOURCE, { action: 'set', href: badgeImage(themeOf(session)) });
    badged.set(tabId, page);
  } catch {}
}

async function clearBadge(tabId) {
  if (badged.get(tabId) !== loads.get(tabId)?.started) return;
  badged.delete(tabId);
  try {
    await inWorld(tabId, BADGE_SOURCE, { action: 'clear' });
  } catch {}
}

/** Fades the cursor out while the debugger can still reach the page. */
async function dismissCursor(tabId) {
  await clearBadge(tabId);
  if (!cursorPresent(tabId)) return;
  try {
    await inCursorWorld(tabId, { action: 'leave' });
    await sleep(380);
  } catch {}
  cursorWorlds.delete(tabId);
}

/** With the debugging bar closed, Chrome has let go of the debugger: remove the overlay another way. */
async function removeCursorWithoutDebugger(tabId) {
  badged.delete(tabId);
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: () => document.querySelectorAll('tabhand-cursor').forEach((element) => element.remove()),
    });
    await chrome.scripting.executeScript({ target: { tabId }, func: tabhandBadge, args: [{ action: 'clear' }] });
  } catch {}
}

/** Moves the agent cursor to x, y. Cosmetic: never fails the action. */
async function showCursor(tabId, sessionId, x, y, { click = false, animate } = {}) {
  const session = sessions[sessionId];
  cursorPos.set(tabId, { x, y });
  try {
    await inCursorWorld(tabId, {
      action: 'move',
      x,
      y,
      click,
      label: lookOf(session).label,
      theme: themeOf(session),
      animate: animate ?? (await watched(tabId)),
    });
  } catch {}
}

/**
 * Moves the agent's cursor onto an element for a step that doesn't click there itself (choosing a
 * dropdown option, pressing a key), so the user sees where it happens. Only for show: a cursor that
 * can't get there never stops the step.
 */
async function cursorOnto(tabId, sessionId, target, { click = false } = {}) {
  if (!target) return;
  try {
    const { x, y } = await elementCenter(tabId, target);
    await showCursor(tabId, sessionId, x, y, { click });
  } catch {}
}

/** The backend node id of the element a page expression or function (called on objectId) gives. */
async function elementFrom(tabId, { expression, objectId, functionDeclaration }, session = null) {
  try {
    const { result } = objectId
      ? await send(tabId, 'Runtime.callFunctionOn', { objectId, functionDeclaration }, { session })
      : await send(tabId, 'Runtime.evaluate', { expression }, { session });
    if (!result?.objectId) return null;
    const { node } = await send(tabId, 'DOM.describeNode', { objectId: result.objectId }, { session });
    return node.backendNodeId ?? null;
  } catch {
    return null;
  }
}

/**
 * The focused element, looking into shadow roots and into same-origin frames, which may hold the
 * focus on an editable body of their own.
 */
const FOCUSED_NODE = `let element = document.activeElement;
  while (element) {
    while (element.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
    const frame = element.tagName === 'IFRAME' || element.tagName === 'FRAME' ? element.contentDocument : null;
    if (!frame?.activeElement) break;
    element = frame.activeElement;
  }`;

/** The element a key press goes to: the focused one, if it isn't the page itself. */
const FOCUSED_ELEMENT = `(() => {
  ${FOCUSED_NODE}
  if (!element) return null;
  const page = element === element.ownerDocument.body || element === element.ownerDocument.documentElement;
  return element.isContentEditable || !page ? element : null;
})()`;

/**
 * The focused element, in whichever frame of the page holds it. A cross-origin frame reports the
 * iframe itself as the page's focused element, so the search moves into that frame's own document.
 */
async function focusedTarget(tabId) {
  let session = null;
  for (;;) {
    const nodeId = await elementFrom(tabId, { expression: FOCUSED_ELEMENT }, session);
    if (!nodeId) return null;
    const target = { nodeId, session };
    const { node } = await send(tabId, 'DOM.describeNode', { backendNodeId: nodeId }, { session }).catch(() => ({ node: {} }));
    const frame = node.frameId ? frameByFrameId(tabId, node.frameId) : null;
    if (!frame) return target;
    session = frame;
  }
}

/** Selects everything a field or editor holds, so what is typed next replaces it. */
async function selectContents(tabId, target) {
  const { object } = await send(tabId, 'DOM.resolveNode', { backendNodeId: target.nodeId }, { session: target.session });
  await send(tabId, 'Runtime.callFunctionOn', {
    objectId: object.objectId,
    functionDeclaration: `function () {
      if (typeof this.select === 'function') { this.select(); return; }
      const range = document.createRange();
      range.selectNodeContents(this);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    }`,
  }, { session: target.session });
}

/** The dropdown an option belongs to, which is where the cursor goes to choose it. */
async function dropdownOf(tabId, target) {
  try {
    const { object } = await send(tabId, 'DOM.resolveNode', { backendNodeId: target.nodeId }, { session: target.session });
    const nodeId = await elementFrom(tabId, { objectId: object.objectId, functionDeclaration: 'function () { return this.closest("select"); }' }, target.session);
    return nodeId ? { nodeId, session: target.session } : null;
  } catch {
    return null;
  }
}

async function setTyping(tabId, typing) {
  const world = cursorWorlds.get(tabId);
  if (!world || world.started !== loads.get(tabId)?.started) return;
  try {
    await inCursorWorld(tabId, { action: 'typing', typing });
  } catch {}
}

/**
 * Types text; while the user watches, at a readable pace with the cursor's typing dots. The last
 * character goes in as a real key press: some pages only read a field when a key goes up, and would
 * otherwise keep what the field held before.
 */
async function insertText(tabId, text, session = null) {
  const characters = [...text];
  const last = /^[^\r\n\t]$/u.test(characters.at(-1) ?? '') ? characters.pop() : '';
  const slow = (await watched(tabId)) && text.length <= 400;
  if (slow) await setTyping(tabId, true);
  try {
    const chunk = slow ? Math.max(1, Math.ceil(characters.length / 45)) : characters.length;
    for (let i = 0; i < characters.length; i += chunk) {
      await insertChunk(tabId, characters.slice(i, i + chunk).join(''), { session });
      if (slow) await sleep(28);
    }
    if (last) await insertChunk(tabId, last, { asKey: true, session });
  } finally {
    if (slow) await setTyping(tabId, false);
  }
}

/** The text of the focused field (through shadow roots and same-origin frames), to tell whether
 * typing landed. */
const FOCUSED_TEXT = `(() => {
  ${FOCUSED_NODE}
  return element ? String(element.value ?? element.textContent ?? '') : '';
})()`;

/** The focused field's text, and whether it's a password field. */
const FOCUSED_FIELD = `(() => {
  ${FOCUSED_NODE}
  return { text: element ? String(element.value ?? element.textContent ?? '') : '', password: element?.type === 'password' };
})()`;

/** What an element holds, for telling the agent what a paste left in it. */
const ELEMENT_FIELD = `function () { return { text: String(this.value ?? this.textContent ?? ''), password: this.type === 'password' }; }`;

/** Text with nothing a person could see: whitespace, and the zero-width characters a hidden scratch
 * field (Google Docs keeps its typing in one) holds. */
const NO_VISIBLE_TEXT = /^[\s\u200b-\u200f\u2060\ufeff]*$/u;

/** A note for the agent when the field doesn't hold what it typed: the page trimmed, reformatted or
 * refused it. */
async function typedNotes(tabId, typed, session = null) {
  try {
    const { result } = await send(tabId, 'Runtime.evaluate', { expression: FOCUSED_FIELD, returnByValue: true }, { session });
    const { text, password } = result.value;
    // Fields drop line breaks, and rich editors keep spaces as non-breaking ones.
    const plain = (value) => value.replace(/\u00a0/g, ' ').replace(/[\r\n]+/g, '');
    if (plain(text).includes(plain(typed))) return [];
    if (password) return ["The password field doesn't hold what was typed: the page changed or refused it."];
    const shown = text.length > 200 ? `${text.slice(0, 200)}…` : text;
    return [`The field now reads "${shown}", not what was typed: the page changed or refused the text.`];
  } catch {
    return [];
  }
}

/** One character typed as a real key: down (which types it), then up. */
async function typeKey(tabId, character) {
  const upper = character.toUpperCase();
  const letter = upper.length === 1 && upper >= 'A' && upper <= 'Z';
  const digit = character >= '0' && character <= '9';
  const event = {
    key: character,
    code: letter ? `Key${upper}` : digit ? `Digit${character}` : undefined,
    windowsVirtualKeyCode: letter || digit ? upper.charCodeAt(0) : 0,
  };
  await send(tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', ...event, text: character });
  await send(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...event });
}

/** Types into the focused field; if a password manager's menu cuts it short, types it again only
 * if it didn't land. */
async function insertChunk(tabId, text, { asKey = false, session = null } = {}) {
  const before = await send(tabId, 'Runtime.evaluate', { expression: FOCUSED_TEXT, returnByValue: true }, { session }).catch(() => null);
  try {
    if (asKey) await typeKey(tabId, text);
    else await send(tabId, 'Input.insertText', { text });
  } catch (error) {
    if (!(error instanceof Interrupted) || !before) throw error;
    const after = await send(tabId, 'Runtime.evaluate', { expression: FOCUSED_TEXT, returnByValue: true }, { session });
    if (after.result.value === before.result.value) await send(tabId, 'Input.insertText', { text });
  }
}

async function setCursorHidden(tabId, hidden) {
  const world = cursorWorlds.get(tabId);
  if (!world || world.started !== loads.get(tabId)?.started) return;
  try {
    await inCursorWorld(tabId, { action: hidden ? 'hide' : 'show' });
  } catch {}
}

// ---------------------------------------------------------------- sessions and tabs

function sessionFor(sessionId, label, theme, look, cwd) {
  sessions[sessionId] ??= { label, theme: theme ?? 'agent', groupId: null, windowId: null, tabIds: [] };
  const session = sessions[sessionId];
  if (look !== undefined) session.look = look;
  if (typeof cwd === 'string' && cwd) session.cwd = cwd.slice(0, 1000);
  delete session.goneAt;
  return session;
}

/** An error that says who owns the tab, so the bridge can let a restarted agent take it back. */
function refused(tabId, kind, text, owner) {
  return Object.assign(new Error(text), {
    refusal: { tabId, kind, ...(owner ? { sessionId: owner[0] } : {}) },
  });
}

/** Every tab command goes through here: agents can only reach tabs their own session opened. */
async function ownedTab(sessionId, tabId, { debug = true } = {}) {
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    throw refused(tabId, 'closed', 'That tab was closed.');
  }
  const session = sessions[sessionId];
  if (!session?.tabIds.includes(tabId)) {
    const owner = sessionEntryOfTab(tabId);
    throw owner
      ? refused(tabId, 'session', "That tab belongs to another agent's session.", owner)
      : refused(tabId, 'user', "That tab is the user's, not one of this session's.");
  }
  if (!debug) return tabId;
  // Before attaching, which Chrome refuses on these pages with an error that says little.
  const restricted = await restrictedPageOf(tab);
  if (restricted) throw new RestrictedPage(restricted);
  await rememberUserTab(tab.windowId);
  lastUsed.set(tabId, Date.now());
  // A stuck tab is left as it is: attaching to it waits on the page, and probing says enough.
  if (!stuckTabs.has(tabId)) await attach(tabId);
  await waitForAnswer(tabId, { loading: Boolean(tab.pendingUrl) });
  // Only looks, so never worth a long wait: a page whose server hasn't answered holds it up until
  // it does (GitHub issue #1).
  if (!cursorPresent(tabId)) await Promise.race([presentCursor(tabId).catch(() => {}), sleep(2_000)]);
  return tabId;
}

async function pickWindow(session) {
  if (session.windowId !== null) {
    try {
      const window = await chrome.windows.get(session.windowId);
      if (window.type === 'normal' && !window.incognito) return window.id;
    } catch {}
  }
  try {
    const window = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
    if (!window.incognito) return window.id;
  } catch {}
  const windows = await chrome.windows.getAll({ windowTypes: ['normal'] });
  const existing = windows.find((window) => !window.incognito);
  if (existing) return existing.id;
  const created = await chrome.windows.create({ focused: false, url: 'about:blank' });
  return created.id;
}

async function retry(fn, attempts = 5) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (error) {
      // Tab strip edits fail while the user is dragging a tab.
      if (i >= attempts || !String(error?.message ?? error).includes('cannot be edited')) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

async function addToGroup(session, tabId, windowId) {
  if (session.groupId !== null) {
    try {
      const group = await chrome.tabGroups.get(session.groupId);
      if (group.windowId === windowId) {
        await retry(() => chrome.tabs.group({ groupId: session.groupId, tabIds: [tabId] }));
        return;
      }
    } catch {}
  }
  session.groupId = await retry(() => chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId } }));
  await chrome.tabGroups.update(session.groupId, { title: lookOf(session).label, color: themeOf(session).group });
}

/** Closes one of the session's tabs the way an agent's close does. */
async function closeTab(tabId) {
  await detach(tabId, { keepCursor: true });
  await chrome.tabs.remove(tabId);
}

/** Closes a tab Tabhand opened but couldn't hand to the agent, so no tab is left the agent can't name. */
async function closeUnopened(tabId) {
  await closeTab(tabId).catch(() => {});
  await forgetTab(tabId);
}

async function endSession(sessionId) {
  const session = sessions[sessionId];
  if (!session) return;
  for (const tabId of session.tabIds) await detach(tabId);
  if (session.groupId !== null) {
    try {
      await chrome.tabGroups.update(session.groupId, { title: `${lookOf(session).label} (done)`, color: 'grey' });
    } catch {}
  }
  delete sessions[sessionId];
  await save();
  updateBadge();
}

function normalizeUrl(input) {
  const raw = String(input ?? '').trim();
  if (!raw) throw new Error('A URL is required.');
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(raw)
    ? raw
    : /^(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(raw)
      ? `http://${raw}`
      : `https://${raw}`;
  const url = new URL(withScheme);
  const restricted = restrictedAddress(url.href);
  if (restricted) throw new RestrictedPage(restricted);
  if (!ALLOWED_SCHEMES.has(url.protocol)) throw new Error(`Only http and https pages are allowed, not ${url.protocol}`);
  return url.href;
}

async function describe(tabId) {
  const tab = await chrome.tabs.get(tabId);
  return { tabId, url: tab.url ?? '', title: tab.title ?? '' };
}

const loadState = (tabId) => loads.get(tabId) ?? { started: 0, stopped: 0, interactive: 0, sameDocument: 0 };
// After DOMContentLoaded, how long to wait for the rest (images, video) before handing back.
// Heavy feeds like X keep loading media for many seconds after they're usable.
const LOAD_GRACE_MS = 3_000;

/** Waits until the navigation that started after `before` is usable: its DOM is ready, and then
 * either it finished loading or the grace period ran out. */
async function waitForPage(tabId, before, timeoutMs) {
  const tracked = loads.get(tabId);
  const dropped = () => loads.get(tabId) !== tracked;
  const ready = await waitUntil(() => {
    const state = loadState(tabId);
    return dropped() || (state.started > before && (state.interactive >= state.started || state.stopped >= state.started));
  }, timeoutMs);
  if (ready && dropped()) {
    // Knocked off mid-load (see pastForeignFrames), so the load events were missed.
    await documentReady(tabId, timeoutMs);
    return true;
  }
  if (!ready) {
    const state = loadState(tabId);
    noteIssue({ kind: 'load-timeout', tabId, before, ...state, attached: attached.has(tabId) });
    return false;
  }
  await waitUntil(() => dropped() || loadState(tabId).stopped >= loadState(tabId).started, LOAD_GRACE_MS);
  return true;
}

/** Waits until the debugger is back on the tab and its page has parsed. */
async function documentReady(tabId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (sessionOfTab(tabId)?.paused) throw new AgentPaused();
    // Chrome drops the debugger too when the load lands on a page it keeps extensions off, and
    // attaching again there only fails, over and over until the time is up.
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) return;
    const restricted = await restrictedPageOf(tab);
    if (restricted) throw new RestrictedPage(restricted);
    try {
      await attach(tabId);
      const { result } = await send(tabId, 'Runtime.evaluate', { expression: 'document.readyState', returnByValue: true });
      if (result.value !== 'loading') return;
    } catch {}
    await sleep(200);
  }
}

/**
 * How long opening, navigating and reloading wait for a page, at most. Agent apps give up on a tool
 * call after a while (often 60 s) and then never learn the tab's id (GitHub issue #1), so a slow
 * page is handed back still loading; a snapshot reads what has arrived.
 */
const PAGE_WAIT_MS = 15_000;
/** How long a snapshot waits for a page that hasn't arrived yet. */
const SNAPSHOT_WAIT_MS = 10_000;

/** Loads a URL and waits for it, up to timeoutMs. Says { loading: true } if it isn't there yet. */
async function navigate(tabId, url, timeoutMs = PAGE_WAIT_MS) {
  const deadline = Date.now() + timeoutMs;
  const before = loadState(tabId).started;
  // Chrome answers Page.navigate only once the server does, which a slow sign-in can take minutes.
  const navigating = send(tabId, 'Page.navigate', { url }, { patient: true });
  const result = await Promise.race([navigating, sleep(timeoutMs).then(() => null)]);
  if (!result) {
    navigating.catch(() => {});
    noteIssue({ kind: 'load-timeout', tabId, url, waiting: 'server' });
    return { loading: true };
  }
  if (result.errorText) throw new Error(`Could not open ${url}: ${result.errorText}`);
  if (!result.loaderId) return { loading: false };
  return { loading: !(await waitForPage(tabId, before, Math.max(1_000, deadline - Date.now()))) };
}

/** Reloads the page, skipping the cache if asked, and waits for it like navigate does. */
async function reload(tabId, ignoreCache) {
  const before = loadState(tabId).started;
  await send(tabId, 'Page.reload', { ignoreCache: Boolean(ignoreCache) });
  return { loading: !(await waitForPage(tabId, before, PAGE_WAIT_MS)) };
}

/** Call before an input event, then settle() after it: waits for any navigation it started. */
function watchNavigation(tabId) {
  const { started, sameDocument } = loadState(tabId);
  return async () => {
    await sleep(400);
    const state = loadState(tabId);
    const loading = state.started > started;
    if (loading) await waitForPage(tabId, started, 15_000);
    return loading || state.sameDocument > sameDocument;
  };
}

// ---------------------------------------------------------------- input helpers

const backgroundTabModifier = chrome.runtime.getPlatformInfo().then(({ os }) => (os === 'mac' ? 4 : 2));

/**
 * Where the element's link goes, when clicking it would follow the link into a new tab or window
 * (target=_blank and the like); null otherwise. Links that download are left to the click.
 */
async function newTabLink(tabId, target) {
  try {
    const { object } = await send(tabId, 'DOM.resolveNode', { backendNodeId: target.nodeId }, { session: target.session });
    const { result } = await send(tabId, 'Runtime.callFunctionOn', {
      objectId: object.objectId,
      returnByValue: true,
      functionDeclaration: `function () {
        const link = this.closest?.('a[href], area[href]');
        if (!link || link.hasAttribute('download')) return null;
        const target = (link.getAttribute('target') || document.querySelector('base[target]')?.getAttribute('target') || '').toLowerCase();
        return target !== '' && !['_self', '_parent', '_top'].includes(target) ? link.href : null;
      }`,
    }, { session: target.session });
    return typeof result.value === 'string' ? result.value : null;
  } catch {
    return null;
  }
}

/** Clicks at x, y, as the user would: left or right, once or twice. */
async function pressAt(tabId, x, y, { modifiers = 0, button = 'left', double = false } = {}) {
  await send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  // A right press tells the page its button is down, which is what brings up its context menu.
  const down = button === 'right' ? { buttons: 2 } : {};
  const press = (clickCount) => ({ x, y, button, clickCount, modifiers });
  const click = async (clickCount) => {
    // A press cut short by a password manager's menu went through: its focus is what brought it up.
    await send(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', ...press(clickCount), ...down }).catch((error) => {
      if (!(error instanceof Interrupted)) throw error;
    });
    await send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...press(clickCount) });
  };
  await click(1);
  if (double) await click(2);
}

/**
 * Turns the wheel at a point, as a hand would. With Control held it is the event a trackpad pinch
 * sends, which canvas apps (Figma, Miro, a map) zoom around the pointer for. A Control turn never
 * scrolls, so on Windows it gets no script-scroll fallback.
 */
async function turnWheelAt(tabId, { x, y }, deltaX, deltaY, { modifiers = 0 } = {}) {
  if (await windows.isWindows) await windows.turnWheel(send, tabId, { x, y }, deltaX, deltaY, { extra: modifiers ? { modifiers } : {}, scrollIfStill: !modifiers });
  else await send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX, deltaY, ...(modifiers ? { modifiers } : {}) });
}

/** How far one browser_scroll zoom turns the wheel: a mouse notch, in the direction that zooms in. */
const ZOOM_WHEEL = 120;

/** What the page holds, in a few characters: it changes when something shows up or goes away. */
const PAGE_LOOK = `document.getElementsByTagName('*').length + ':' + (document.body?.innerText.length ?? 0)`;

/**
 * Gives what a hover brings up time to appear: at least `least` ms, then until the page has stopped
 * changing for `quiet` ms, or `most` ms in all (a page that never stops, a clock or a carousel).
 */
async function settledAfterHover(tabId, { least = 900, quiet = 500, most = 3000 } = {}) {
  const look = () => send(tabId, 'Runtime.evaluate', { expression: PAGE_LOOK, returnByValue: true }).then((reply) => reply.result.value, () => null);
  const started = Date.now();
  let seen = await look();
  let changed = started;
  while (Date.now() - started < most) {
    await sleep(100);
    const now = await look();
    if (now !== seen) {
      seen = now;
      changed = Date.now();
    }
    if (Date.now() - started >= least && Date.now() - changed >= quiet) break;
  }
}

/** tabId -> the drag Chrome would have started natively, while a drag is being made */
const interceptedDrags = new Map();

/**
 * The element a ref or some text points at, for steps that act on one (hover, drag). Notes say so
 * when the text matched several elements and the first was used, or when it was inside a frame.
 */
async function targetElement(tabId, { ref, text }, verb, notes) {
  if ((ref === undefined || ref === null || ref === '') && text) {
    const found = await findByText(tabId, String(text));
    if (!found.target) {
      const looked = found.searched.length ? `Searched ${found.searched.join(', ')}` : 'Nothing could be searched';
      const missed = found.skipped.length ? `, but couldn't search ${found.skipped.join(', ')}` : '';
      throw new Error(`No element on the page shows "${text}". ${looked}${missed}. Take a new browser_snapshot to check the wording.`);
    }
    if (found.count > 1) notes.push(`${found.count} elements show "${text}"; this ${verb} the first. To use another, give more of its text, or its ref from browser_snapshot.`);
    if (found.target.session) notes.push(`"${text}" is inside a frame (${found.target.session.url}); the step worked there.`);
    return found.target;
  }
  return refTarget(tabId, ref);
}

/** What to call an element when telling the agent about it: its label, or the text it shows. */
async function nameOf(tabId, target, fallback) {
  try {
    const { object } = await send(tabId, 'DOM.resolveNode', { backendNodeId: target.nodeId }, { session: target.session });
    const { result } = await send(tabId, 'Runtime.callFunctionOn', {
      objectId: object.objectId,
      returnByValue: true,
      functionDeclaration: `function () {
        const text = this.getAttribute?.('aria-label') || this.innerText || this.textContent || this.getAttribute?.('alt') || this.value || '';
        return String(text).replace(/\\s+/g, ' ').trim().slice(0, 60);
      }`,
    }, { session: target.session });
    return result.value || fallback || '';
  } catch {
    return fallback || '';
  }
}

/** Where an element sits among its siblings, to tell afterwards whether a drag moved it. */
async function placeOf(tabId, target) {
  try {
    const { object } = await send(tabId, 'DOM.resolveNode', { backendNodeId: target.nodeId }, { session: target.session });
    const { result } = await send(tabId, 'Runtime.callFunctionOn', {
      objectId: object.objectId,
      returnByValue: true,
      functionDeclaration: `function () {
        // A ref often names the button or handle inside a row; it is the row that moves.
        let item = this;
        while (item.parentElement?.children.length === 1 && item.parentElement !== document.body) item = item.parentElement;
        const parent = item.parentElement;
        return { connected: this.isConnected, index: parent ? [...parent.children].indexOf(item) : -1, count: parent ? parent.children.length : 0 };
      }`,
    }, { session: target.session });
    return result.value;
  } catch {
    return null;
  }
}

/** Runs on an element: where its centre is on screen right now, and whether it shows there: inside
 * the window and inside every box around it that clips or scrolls. A drop there lands on it only if
 * it does. Null if it has no box. */
const LOOK_AT = `function () {
  const box = this.getBoundingClientRect();
  if (!box.width && !box.height) return null;
  const x = box.left + box.width / 2;
  const y = box.top + box.height / 2;
  let shows = x >= 0 && y >= 0 && x <= innerWidth && y <= innerHeight;
  for (let node = this.parentElement ?? this.getRootNode()?.host; shows && node && node !== document.body && node !== document.documentElement; node = node.parentElement ?? node.getRootNode()?.host) {
    const style = getComputedStyle(node);
    if (style.overflowX === 'visible' && style.overflowY === 'visible') continue;
    const clip = node.getBoundingClientRect();
    shows = x >= clip.left && x <= clip.right && y >= clip.top && y <= clip.bottom;
  }
  return { x, y, shows };
}`;

/** Runs on an element: the box of the nearest ancestor that scrolls (not the page itself), or null. */
const SCROLL_BOX = `function () {
  for (let node = this.parentElement ?? this.getRootNode()?.host; node && node !== document.body && node !== document.documentElement; node = node.parentElement ?? node.getRootNode()?.host) {
    const style = getComputedStyle(node);
    const scrolls = (overflow, size, shown) => /auto|scroll|overlay/.test(overflow) && size > shown;
    if (scrolls(style.overflowY, node.scrollHeight, node.clientHeight) || scrolls(style.overflowX, node.scrollWidth, node.clientWidth)) {
      const box = node.getBoundingClientRect();
      return { left: box.left, top: box.top, right: box.right, bottom: box.bottom };
    }
  }
  return null;
}`;

/** Runs on an iframe: where the document inside it starts, in the parent's viewport. */
const FRAME_OFFSET = `function () {
  const box = this.getBoundingClientRect();
  const style = getComputedStyle(this);
  return { x: box.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft), y: box.top + parseFloat(style.borderTopWidth) + parseFloat(style.paddingTop) };
}`;

/** The element in its parent document that hosts a frame. */
async function frameOwner(tabId, frame) {
  if (!frame.owner) {
    const parent = frame.parentId ? frameBySession(tabId, frame.parentId) : null;
    const { backendNodeId } = await send(tabId, 'DOM.getFrameOwner', { frameId: frame.frameId }, { session: parent });
    frame.owner = { nodeId: backendNodeId, session: parent };
  }
  return frame.owner;
}

/** Adds the place of each frame around a point inside it, up to the page's own viewport. */
async function toTop(tabId, session, point) {
  let { x, y } = point;
  for (let frame = session; frame; frame = frame.parentId ? frameBySession(tabId, frame.parentId) : null) {
    const owner = await frameOwner(tabId, frame);
    const { object } = await send(tabId, 'DOM.resolveNode', { backendNodeId: owner.nodeId }, { session: owner.session });
    const { result } = await send(tabId, 'Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: FRAME_OFFSET, returnByValue: true }, { session: owner.session });
    x += result.value.x;
    y += result.value.y;
  }
  return { x, y };
}

/** Scrolls the frames around a session into the page's view, so their content can be reached. */
async function bringFramesIntoView(tabId, session) {
  for (let frame = session; frame; frame = frame.parentId ? frameBySession(tabId, frame.parentId) : null) {
    try {
      const owner = await frameOwner(tabId, frame);
      await send(tabId, 'DOM.scrollIntoViewIfNeeded', { backendNodeId: owner.nodeId }, { session: owner.session });
    } catch {}
  }
}

/** The part of the screen an element scrolls in: its scrolling box where it is on screen, else the whole view. */
async function scrollAreaOf(tabId, target, view) {
  let box = null;
  try {
    const { object } = await send(tabId, 'DOM.resolveNode', { backendNodeId: target.nodeId }, { session: target.session });
    ({ result: { value: box } } = await send(tabId, 'Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: SCROLL_BOX, returnByValue: true }, { session: target.session }));
    if (box && target.session) {
      const topLeft = await toTop(tabId, target.session, { x: box.left, y: box.top });
      const bottomRight = await toTop(tabId, target.session, { x: box.right, y: box.bottom });
      box = { left: topLeft.x, top: topLeft.y, right: bottomRight.x, bottom: bottomRight.y };
    }
  } catch {}
  box ??= { left: 0, top: 0, right: view.width, bottom: view.height };
  return { left: Math.max(0, box.left), top: Math.max(0, box.top), right: Math.min(view.width, box.right), bottom: Math.min(view.height, box.bottom) };
}

/**
 * Presses on one point and lets go on an element or another point, moving in small steps, the way a
 * hand drags. Pages read this three ways, and all three work from here:
 *  - mouse events (mousedown, mousemove with the button held, mouseup), as sortable lists built
 *    on SortableJS's fallback mode or a drag handle do;
 *  - the browser's own HTML5 drag and drop (draggable=true, dragstart, dragover, drop). Chrome
 *    starts those as an operating system drag, which a background tab never completes, so the
 *    drag is taken over (Input.setInterceptDrags) and played into the page as drag events;
 *  - pointer events, which Chrome makes from the same mouse events.
 * The button is held still for a moment first, as lists that want a press delay (dnd-kit's) need.
 * If the element is out of sight, the page is scrolled with the wheel while the item is held, as
 * a hand would, until it shows. onGlide hears where the last stretch of the drag is headed.
 * destination is the backend node id of the element to drop on, or an { x, y } point.
 */
async function dragFrom(tabId, from, destination, { paceMs = 16, holdMs = 300, onGlide } = {}) {
  const STEPS = 12;
  const group = 'tabhand-drag';
  const targetSession = destination?.nodeId ? destination.session : null;
  interceptedDrags.delete(tabId);
  await send(tabId, 'Input.setInterceptDrags', { enabled: true });
  let native = null;
  let last = { x: Math.round(from.x), y: Math.round(from.y) };
  let reached = true;
  /** Moves the held item to x, y: a mouse move, or, once Chrome has handed over a native drag, a dragOver. */
  const moveTo = async (x, y) => {
    last = { x: Math.round(x), y: Math.round(y) };
    if (native) {
      await send(tabId, 'Input.dispatchDragEvent', { type: 'dragOver', ...last, data: native });
    } else {
      await send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', ...last, button: 'left', buttons: 1 });
      // Moving far enough on a draggable element is what starts a native drag.
      native = interceptedDrags.get(tabId) ?? null;
      if (native) await send(tabId, 'Input.dispatchDragEvent', { type: 'dragEnter', ...last, data: native });
    }
  };
  try {
    let look;
    let view;
    if (destination && typeof destination === 'object' && !destination.nodeId) {
      // A point on screen, already checked against the window: it shows wherever it is.
      look = async () => ({ ...destination, shows: true });
    } else {
      await bringFramesIntoView(tabId, destination.session);
      view = await viewportLook(tabId);
      const { object } = await send(tabId, 'DOM.resolveNode', { backendNodeId: destination.nodeId, objectGroup: group }, { session: destination.session });
      /** The destination now: its centre and whether it shows there (see LOOK_AT), in page coordinates. */
      look = async () => {
        const seen = await send(tabId, 'Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: LOOK_AT, returnByValue: true }, { session: destination.session }).then(
          (reply) => reply.result.value,
          () => null,
        );
        if (!seen) return null;
        const at = destination.session ? await toTop(tabId, destination.session, seen) : seen;
        return { ...at, shows: seen.shows && at.x >= 0 && at.y >= 0 && at.x <= view.width && at.y <= view.height };
      };
      if (!(await look())) throw new Error('The element to drop on is not visible on the page. Take a new browser_snapshot.');
    }
    await send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', ...last });
    await send(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', ...last, button: 'left', buttons: 1, clickCount: 1 }).catch((error) => {
      if (!(error instanceof Interrupted)) throw error;
    });
    await sleep(holdMs);

    let target = await look();
    if (target && !target.shows) {
      // Out of sight. Start the drag with a nudge towards it (libraries lift the item on the first
      // movement, and some drop it if the page scrolls before that), then scroll while holding it.
      reached = false;
      const { cssVisualViewport: view } = await send(tabId, 'Page.getLayoutMetrics');
      const toward = (distance) => Math.sign(distance) * Math.min(Math.abs(distance), 5);
      for (let step = 1; step <= 4; step++) await moveTo(last.x + toward(target.x - last.x), last.y + toward(target.y - last.y));
      const within = (value, low, high) => Math.min(Math.max(value, low), high);
      // First with the wheel, as a hand would. Some libraries put the held item under the pointer, so
      // the wheel never reaches the page; they scroll by themselves when it is held near the edge of
      // the box, so then that.
      let mode = 'wheel';
      let stuck = 0;
      let flips = 0;
      let heading = 0;
      let movedAt = Date.now();
      for (const until = Date.now() + 12_000; Date.now() < until; ) {
        const dx = target.x - last.x;
        const dy = target.y - last.y;
        const outside = (point, size) => point < 0 || point > size;
        // Along the axis it is out of view on; if it is in view but clipped by a box, the longer one.
        const sideways = outside(target.x, view.clientWidth) || (!outside(target.y, view.clientHeight) && Math.abs(dx) > Math.abs(dy));
        let area = null;
        if (mode === 'wheel') {
          // Bring it up to where the item is held, in steps of at most 600.
          const gap = sideways ? dx : dy;
          const wheel = Math.sign(gap) * Math.min(Math.max(Math.round(Math.abs(gap)), 1), 600);
          if (await windows.isWindows) await windows.turnWheel(send, tabId, last, sideways ? wheel : 0, sideways ? 0 : wheel, { extra: { buttons: 1 }, settleMs: 80 });
          else await send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseWheel', ...last, deltaX: sideways ? wheel : 0, deltaY: sideways ? 0 : wheel, buttons: 1 });
          await moveTo(last.x, last.y);
          // Pages that scroll or draw a long list as they go need a moment to catch up.
          await sleep(80);
        } else {
          // They scroll faster the closer to the edge the item is held, and keep going while it is in
          // the edge zone: hold it right at the edge while far away, and ease off as it gets near.
          area = await scrollAreaOf(tabId, destination, { width: view.clientWidth, height: view.clientHeight });
          const size = sideways ? area.right - area.left : area.bottom - area.top;
          const away = sideways ? target.x - (area.left + area.right) / 2 : target.y - (area.top + area.bottom) / 2;
          const inset = Math.max(4, 0.2 * size * (1 - Math.min(Math.max(Math.abs(away) / 800, 0.08), 1)));
          const edge = away > 0 ? 1 : -1;
          const x = sideways ? (edge > 0 ? area.right - inset : area.left + inset) : within(last.x, area.left + 6, area.right - 6);
          const y = sideways ? within(last.y, area.top + 6, area.bottom - 6) : edge > 0 ? area.bottom - inset : area.top + inset;
          if (Math.abs(x - last.x) > 1 || Math.abs(y - last.y) > 1) await moveTo(x, y);
          await sleep(10);
        }
        const now = await look();
        if (!now) break;
        const moved = Math.hypot(now.x - target.x, now.y - target.y) > 1;
        // Pages that scroll on their own as well make the wheel overshoot back and forth.
        const goes = Math.sign(sideways ? now.x - last.x : now.y - last.y);
        if (mode === 'wheel' && heading !== 0 && goes !== heading) flips++;
        heading = goes;
        target = now;
        // Arrived: it shows, and (when scrolling by the edge) it is clear of the edge zones, so that
        // letting go there does not scroll on.
        const middle = (box, point) => (sideways ? Math.abs(point.x - (box.left + box.right) / 2) < 0.25 * (box.right - box.left) : Math.abs(point.y - (box.top + box.bottom) / 2) < 0.25 * (box.bottom - box.top));
        if (now.shows && (!area || middle(area, now))) {
          reached = true;
          if (mode === 'edge') await moveTo(now.x, now.y);
          break;
        }
        if (mode === 'wheel' && flips >= 2) {
          mode = 'edge';
          movedAt = Date.now();
        } else if (moved) {
          stuck = 0;
          movedAt = Date.now();
        } else if (mode === 'wheel' ? ++stuck >= 2 : Date.now() - movedAt > 800) {
          // Not getting closer: the page can't scroll that way, or something else is in the way.
          if (mode === 'edge') break;
          mode = 'edge';
          movedAt = Date.now();
        }
      }
      // Whatever scrolled may still be settling; libraries measure the lists again a moment after.
      await sleep(250);
    }

    // The last stretch: from where the item is held to the element.
    const end = (await look()) ?? target ?? last;
    onGlide?.(end);
    const start = { ...last };
    for (let step = 1; step <= STEPS; step++) {
      await moveTo(start.x + ((end.x - start.x) * step) / STEPS, start.y + ((end.y - start.y) * step) / STEPS);
      await sleep(paceMs);
    }
    if (native) {
      await send(tabId, 'Input.dispatchDragEvent', { type: 'dragOver', ...last, data: native });
      await send(tabId, 'Input.dispatchDragEvent', { type: 'drop', ...last, data: native });
    }
  } finally {
    // Always let go of the button and give the browser its own drags back, whatever went wrong.
    await send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...last, button: 'left', buttons: 0, clickCount: 1 }).catch(() => {});
    await send(tabId, 'Input.setInterceptDrags', { enabled: false }).catch(() => {});
    send(tabId, 'Runtime.releaseObjectGroup', { objectGroup: group }, { session: targetSession }).catch(() => {});
    interceptedDrags.delete(tabId);
  }
  return { native: Boolean(native), reached };
}

/** uploadId -> the session sending it and each file's base64 pieces, until upload_files */
const uploads = new Map();

async function isFileField(tabId, target) {
  const { node } = await send(tabId, 'DOM.describeNode', { backendNodeId: target.nodeId }, { session: target.session });
  const attributes = node.attributes ?? [];
  const type = attributes[attributes.indexOf('type') + 1];
  return node.nodeName === 'INPUT' && attributes.includes('type') && type?.toLowerCase() === 'file';
}

/**
 * Runs in the page and lists its file fields (enabled <input type=file>) in page order, looking
 * into shadow roots and same-origin frames. Called on an element with 'near' it lists the ones
 * nearest it: the field of the label it is in, or those under the closest ancestor (crossing shadow
 * roots) that has any. Called with 'all' on a document it lists every one in that document.
 */
const FIND_FILE_FIELDS = `function (scope) {
  const isField = (element) => element.matches('input[type="file" i]') && !element.disabled;
  const within = (root) => {
    const found = [];
    for (const element of root.querySelectorAll('*')) {
      if (isField(element)) found.push(element);
      if (element.shadowRoot) found.push(...within(element.shadowRoot));
      if (element.matches('iframe, frame')) {
        try {
          if (element.contentDocument) found.push(...within(element.contentDocument));
        } catch {}
      }
    }
    return found;
  };
  if (scope === 'all') return within(this);
  const control = this.closest('label')?.control;
  if (control && isField(control)) return [control];
  for (let node = this; node; node = node.parentNode || node.host) {
    if (node.nodeType === Node.DOCUMENT_NODE) return within(node);
    const found = node.nodeType === Node.ELEMENT_NODE && isField(node) ? [node] : within(node);
    if (found.length) return found;
  }
  return [];
}`;

/** How the page's file fields read in an error, so an agent can tell them apart. */
const DESCRIBE_FILE_FIELDS = `function () {
  return this.map((field) => {
    const attributes = ['id', 'name', 'accept', 'aria-label'].filter((name) => field.getAttribute(name)).map((name) => name + '="' + field.getAttribute(name).slice(0, 40) + '"');
    return '<input type="file"' + (attributes.length ? ' ' + attributes.join(' ') : '') + '>';
  });
}`;

/**
 * The file fields a search found in one document, read back: how each reads, and the first one's
 * backend node id. listId is the array the page gave (an object in that document's session).
 */
async function readFileFields(tabId, listId, session) {
  const { result: described } = await send(tabId, 'Runtime.callFunctionOn', { objectId: listId, functionDeclaration: DESCRIBE_FILE_FIELDS, returnByValue: true }, { session });
  const fields = described.value ?? [];
  if (!fields.length) return { fields, nodeId: null };
  const { result: first } = await send(tabId, 'Runtime.callFunctionOn', { objectId: listId, functionDeclaration: 'function () { return this[0]; }' }, { session });
  const { node } = await send(tabId, 'DOM.describeNode', { objectId: first.objectId }, { session });
  return { fields, nodeId: node.backendNodeId };
}

/**
 * The file field a button was for, when clicking it opened no picker Tabhand could intercept: the
 * page keeps its <input type=file> out of sight and opens it later, or from a script. Looks where a
 * person would: the field of the button's label, then the closest ancestor with one, then the whole
 * page, every frame and shadow root in it. It never guesses between several, and says so when the
 * page has none, which is how a page that opens its picker with showOpenFilePicker() reads.
 */
async function fileFieldNear(tabId, target) {
  const group = 'tabhand-file-fields';
  const release = (session) => send(tabId, 'Runtime.releaseObjectGroup', { objectGroup: group }, { session }).catch(() => {});
  const sessions = new Set([target.session ?? null]);
  try {
    const { object } = await send(tabId, 'DOM.resolveNode', { backendNodeId: target.nodeId, objectGroup: group }, { session: target.session });
    const { result: near } = await send(tabId, 'Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: FIND_FILE_FIELDS, arguments: [{ value: 'near' }], objectGroup: group }, { session: target.session });
    const closest = await readFileFields(tabId, near.objectId, target.session);
    if (closest.fields.length === 1) return { nodeId: closest.nodeId, session: target.session };

    let found = closest.fields.length ? [{ ...closest, session: target.session }] : [];
    if (!found.length) {
      // Nothing near it: the page's own document, then each frame Chrome runs in a process of its own.
      for (const session of [null, ...(frameSessions.get(tabId)?.values() ?? [])]) {
        sessions.add(session);
        try {
          const { result: all } = await send(tabId, 'Runtime.evaluate', { expression: `(${FIND_FILE_FIELDS}).call(document, 'all')`, objectGroup: group }, { session });
          const read = await readFileFields(tabId, all.objectId, session);
          if (read.fields.length) found.push({ ...read, session });
        } catch {}
      }
    }
    const fields = found.flatMap((each) => each.fields);
    if (fields.length === 1) return { nodeId: found[0].nodeId, session: found[0].session };
    if (!fields.length) {
      throw new Error(
        "Clicking that didn't open a file picker, and the page has no <input type=\"file\"> to fill. A page like that opens its picker with showOpenFilePicker(), which Tabhand can't fill. Ask the user to attach the file themselves, or look for another way in (a drag-and-drop area, an import by link).",
      );
    }
    throw new Error(
      `Clicking that didn't open a file picker, and the page has ${fields.length} file fields, so Tabhand won't guess which one is meant: ${fields.join(', ')}. Pass the ref of the right file field if the snapshot shows it, or the ref of the button that opens it, or ask the user to attach the file.`,
    );
  } finally {
    for (const session of sessions) release(session);
  }
}

/**
 * Clicks something that opens a file picker, with the picker intercepted; returns its field. A
 * click that opens none falls back to the page's own file field (see fileFieldNear).
 */
async function fileFieldFromPicker(tabId, sessionId, target) {
  const sessions = target.session ? [null, target.session] : [null];
  for (const session of sessions) {
    // A frame's Page domain has to be on before it will intercept its own file chooser.
    if (session) await send(tabId, 'Page.enable', {}, { session });
    await send(tabId, 'Page.setInterceptFileChooserDialog', { enabled: true }, { session });
  }
  let chooser;
  try {
    const opened = waitForEvent(tabId, 'Page.fileChooserOpened', 5_000);
    const { x, y } = await elementCenter(tabId, target);
    await showCursor(tabId, sessionId, x, y, { click: true });
    await pressAt(tabId, x, y);
    chooser = await opened;
  } finally {
    for (const session of sessions) await send(tabId, 'Page.setInterceptFileChooserDialog', { enabled: false }, { session }).catch(() => {});
  }
  if (!chooser?.backendNodeId) return fileFieldNear(tabId, target);
  const frame =
    (chooser.sessionId ? frameBySession(tabId, chooser.sessionId) : null) ??
    (chooser.frameId && chooser.frameId !== topFrameId(tabId) ? frameByFrameId(tabId, chooser.frameId) : null);
  return { nodeId: chooser.backendNodeId, session: frame };
}

/** Runs on the file field in the page: hands it the files as if the user had picked them. */
const ATTACH_FILES = `function (files) {
  if (files.length > 1 && !this.multiple) throw new Error('That field takes one file at a time.');
  const transfer = new DataTransfer();
  for (const { name, type, base64 } of files) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    transfer.items.add(new File([bytes], name, { type }));
  }
  this.files = transfer.files;
  this.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  this.dispatchEvent(new Event('change', { bubbles: true }));
}`;

/**
 * Picks an option in a dropdown (<select>): the option itself, or, given the dropdown, the option
 * whose text or value matches. A closed dropdown's options have no box on the page to click, so
 * this does what picking one does: select it and tell the page it changed. Returns null when the
 * element isn't part of a dropdown.
 */
const CHOOSE_OPTION = `function (wanted) {
  const option = this.tagName === 'OPTION' ? this : null;
  const select = option ? option.closest('select') : this.tagName === 'SELECT' ? this : null;
  if (!select) return null;
  let target = option;
  if (!target) {
    const want = String(wanted ?? '').trim().toLowerCase();
    const options = [...select.options];
    if (!want) return { missing: options.map((each) => each.label.trim()) };
    target =
      options.find((each) => each.label.trim().toLowerCase() === want || each.value.toLowerCase() === want) ??
      options.find((each) => want && each.label.trim().toLowerCase().includes(want));
    if (!target) return { missing: options.map((each) => each.label.trim()) };
  }
  if (target.disabled || select.disabled) return { disabled: target.label.trim() };
  target.selected = select.multiple ? !target.selected : true;
  select.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  select.dispatchEvent(new Event('change', { bubbles: true }));
  return { chose: target.label.trim() };
}`;

async function chooseOption(tabId, target, wanted) {
  const { object } = await send(tabId, 'DOM.resolveNode', { backendNodeId: target.nodeId }, { session: target.session });
  const { result } = await send(tabId, 'Runtime.callFunctionOn', {
    objectId: object.objectId,
    functionDeclaration: CHOOSE_OPTION,
    arguments: [{ value: wanted ?? null }],
    returnByValue: true,
  }, { session: target.session });
  const outcome = result.value;
  if (!outcome) return null;
  if (outcome.missing) throw new Error(`That dropdown has no option "${wanted}". Its options: ${outcome.missing.map((label) => `"${label}"`).join(', ')}.`);
  if (outcome.disabled) throw new Error(`"${outcome.disabled}" can't be chosen right now: it's disabled.`);
  return outcome.chose;
}

/** True when the element, or something inside it, has the focus (looking into shadow roots). */
const HAS_FOCUS = `function () {
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  if (!active) return false;
  for (let node = active; node; node = node.parentNode ?? node.host) if (node === this) return true;
  // Typing into part of a focused editable area, or into a field whose shadow root is closed (the
  // page only shows its host as focused), lands in the right place too.
  for (let node = this.parentNode ?? this.host; node; node = node.parentNode ?? node.host) {
    if (node === active) return active.isContentEditable || (!active.shadowRoot && this.getRootNode() !== document);
  }
  return false;
}`;

async function hasFocus(tabId, target) {
  try {
    const { object } = await send(tabId, 'DOM.resolveNode', { backendNodeId: target.nodeId }, { session: target.session });
    const { result } = await send(tabId, 'Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: HAS_FOCUS, returnByValue: true }, { session: target.session });
    return result.value === true;
  } catch {
    return false;
  }
}

/** The message every ref that no longer names its own document gets. */
function staleRef(ref) {
  return new Error(
    `"${ref}" isn't from a snapshot of this page (the page changed, or it came from another tab). Take a new browser_snapshot and use a ref from it.`,
  );
}

/**
 * How a ref's element is named to the agent: its accessibility role and name. A plain element the
 * page made clickable has no role of its own, so it keeps the kind the outline gave it.
 */
function refLabel(recorded) {
  const role = recorded.role && !['generic', 'none', 'presentation'].includes(recorded.role) ? recorded.role : recorded.kind || 'element';
  const name = recorded.name || recorded.label;
  return name ? `${role} "${name}"` : role;
}

/** The message for a ref whose element has left the page, naming it so the agent can find it again. */
function goneRef(ref, recorded) {
  const named = recorded ? `${refLabel(recorded)} (${ref})` : ref;
  const find = recorded?.name
    ? ` Use browser_snapshot with find: ${JSON.stringify(recorded.name)} to get its new ref.`
    : ' Take a new browser_snapshot to get a new ref.';
  return new Error(`${named} is gone from the page.${find}`);
}

/**
 * Whether a ref's backend node still names an element of its document. A page that re-renders
 * replaces its elements: the old node still answers, but it is no longer part of the page.
 */
async function nodeConnected(tabId, target) {
  try {
    const { object } = await send(tabId, 'DOM.resolveNode', { backendNodeId: target.nodeId }, { session: target.session });
    const { result } = await send(tabId, 'Runtime.callFunctionOn', {
      objectId: object.objectId,
      functionDeclaration: 'function () { return this.isConnected === true; }',
      returnByValue: true,
    }, { session: target.session });
    await send(tabId, 'Runtime.releaseObject', { objectId: object.objectId }, { session: target.session }).catch(() => {});
    return result?.value === true;
  } catch {
    return false;
  }
}

/**
 * The element a re-rendered ref now names: the live elements of its own document with the same
 * accessibility role and name. One is it. With several, the ref's remembered place picks one only
 * when the page holds the same number of them as when the snapshot was taken; never a guess.
 */
async function findRefAgain(tabId, recorded, session) {
  if (!recorded.role || !recorded.name) return null;
  const { nodes } = await send(tabId, 'Accessibility.getFullAXTree', {}, { session });
  const matches = [];
  const seen = new Set();
  for (const node of nodes) {
    if (node.ignored || !node.backendDOMNodeId || seen.has(node.backendDOMNodeId)) continue;
    if ((node.role?.value ?? '') !== recorded.role || cleanName(node.name?.value) !== recorded.name) continue;
    seen.add(node.backendDOMNodeId);
    matches.push(node);
  }
  const sameCount = matches.length === recorded.count && recorded.index !== null;
  const chosen = matches.length === 1 ? matches[0] : sameCount ? matches[recorded.index] : null;
  return chosen ? { nodeId: chosen.backendDOMNodeId } : null;
}

/**
 * The element a ref names: the page's own (e123), or one inside a frame of its own (f1e123). A
 * frame's ref also carries the document its snapshot read, so a frame that has navigated since
 * refuses it rather than acting on whatever has the same node id in the new document. When the
 * element was re-rendered away, it is found again in the same document by its role and name
 * (see findRefAgain), so the agent keeps its ref.
 */
async function refTarget(tabId, ref) {
  const text = String(ref ?? '').trim();
  const match = /^(?:(f\d+))?e(\d+)$/.exec(text);
  if (!match) throw new Error(`"${ref}" is not a ref from browser_snapshot (they look like e123, or f1e123 for an element inside a frame).`);
  const entry = snapshotRefs.get(tabId);
  const recorded = entry?.refs.get(text);
  if (!recorded) throw staleRef(ref);
  let session = null;
  if (match[1]) {
    const frame = recorded.frameId ? frameByFrameId(tabId, recorded.frameId) : null;
    if (!frame || !recorded.loaderId) throw staleRef(ref);
    try {
      const { frameTree } = await send(tabId, 'Page.getFrameTree', {}, { session: frame });
      if (frameTree.frame.loaderId !== recorded.loaderId) throw staleRef(ref);
    } catch (error) {
      if (/isn't from a snapshot of this page/.test(String(error?.message))) throw error;
      throw staleRef(ref);
    }
    session = frame;
  } else {
    // A ref from before the page navigated belongs to another document, even if its old node
    // still answers: the refs are dropped on a navigation this far, and this catches a late one.
    const loaderId = loads.get(tabId)?.loaderId;
    if (loaderId && entry?.loaderId && loaderId !== entry.loaderId) throw staleRef(ref);
  }
  if (await nodeConnected(tabId, { nodeId: recorded.nodeId, session })) return { nodeId: recorded.nodeId, session };
  const again = await findRefAgain(tabId, recorded, session);
  if (!again) throw goneRef(text, recorded);
  recorded.nodeId = again.nodeId;
  noteStep(tabId, `${text} was re-rendered; Tabhand found ${refLabel(recorded)} again.`);
  return { nodeId: again.nodeId, session };
}

/**
 * Plain elements a page made clickable without saying so (a div with a click handler), which the
 * accessibility tree has no role for: those its style gives the pointing hand. Only the outermost
 * of each, since what's inside inherits the cursor. Also the elements that say they can be dragged
 * (draggable="true", as the rows of a sortable list do), so a drag can name the one it means.
 */
async function pointerElements(tabId, session = null) {
  const clickable = new Set();
  const draggable = new Set();
  try {
    const { documents, strings } = await send(tabId, 'DOMSnapshot.captureSnapshot', { computedStyles: ['cursor'] }, { session });
    const pointer = strings.indexOf('pointer');
    const draggableName = strings.indexOf('draggable');
    const isTrue = strings.indexOf('true');
    for (const { nodes, layout } of documents) {
      const pointing = new Map(layout.nodeIndex.map((node, i) => [node, pointer >= 0 && layout.styles[i]?.[0] === pointer]));
      for (const [node, isPointer] of pointing) {
        if (nodes.nodeType[node] !== 1) continue;
        const attributes = nodes.attributes?.[node] ?? [];
        for (let i = 0; i + 1 < attributes.length; i += 2) {
          if (attributes[i] === draggableName && attributes[i + 1] === isTrue) draggable.add(nodes.backendNodeId[node]);
        }
        if (!isPointer) continue;
        let parent = nodes.parentIndex[node];
        while (parent >= 0 && !pointing.has(parent)) parent = nodes.parentIndex[parent];
        if (parent < 0 || !pointing.get(parent)) clickable.add(nodes.backendNodeId[node]);
      }
    }
  } catch {}
  return { clickable, draggable };
}

/** Finds the element showing some text, for clicks on things a snapshot gives no ref: the innermost
 * visible one whose text, or label, alt text or title, is exactly it (ignoring case and spacing), or
 * else has it. Returns [element, how many matched]. */
const ELEMENT_BY_TEXT = `function (wanted) {
  const plain = (text) => String(text ?? '').replace(/\\s+/g, ' ').trim().toLowerCase();
  const target = plain(wanted);
  // Web components keep their text in shadow roots; look in the open ones too.
  const elements = [];
  const collect = (root) => {
    for (const element of root.querySelectorAll('*')) {
      if (!['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE'].includes(element.tagName)) elements.push(element);
      if (element.shadowRoot) collect(element.shadowRoot);
    }
  };
  collect(document.body ?? document.documentElement);
  const visible = (element) => {
    const box = element.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && getComputedStyle(element).visibility !== 'hidden';
  };
  const names = (element) => [element.textContent, ...['aria-label', 'alt', 'title'].map((name) => element.getAttribute(name))].map(plain).filter(Boolean);
  const innermost = (test) => {
    const matches = elements.filter((element) => names(element).some(test));
    return matches.filter((element) => !matches.some((other) => other !== element && element.contains(other))).filter(visible);
  };
  let found = innermost((text) => text === target);
  if (!found.length) found = innermost((text) => text.includes(target));
  return [found[0] ?? null, found.length];
}`;

async function elementByText(tabId, text, session = null) {
  const objectGroup = 'tabhand-find';
  try {
    const { result: list, exceptionDetails } = await send(tabId, 'Runtime.evaluate', { expression: `(${ELEMENT_BY_TEXT})(${JSON.stringify(text)})`, objectGroup }, { session });
    if (exceptionDetails) throw new Error(`Couldn't search the page for "${text}": ${exceptionDetails.exception?.description?.split('\n')[0] ?? exceptionDetails.text}`);
    const item = (index, byValue) =>
      send(tabId, 'Runtime.callFunctionOn', { objectId: list.objectId, functionDeclaration: `function () { return this[${index}]; }`, returnByValue: byValue, objectGroup }, { session });
    const { result: count } = await item(1, true);
    if (!count.value) return await elementByName(tabId, text, session);
    const { result: element } = await item(0, false);
    const { node } = await send(tabId, 'DOM.describeNode', { objectId: element.objectId }, { session });
    return { target: { nodeId: node.backendNodeId, session }, count: count.value };
  } finally {
    send(tabId, 'Runtime.releaseObjectGroup', { objectGroup }, { session }).catch(() => {});
  }
}

/**
 * The element the accessibility tree names with this text, for labels the page's text doesn't hold
 * (generated by CSS, in a closed shadow root, or borrowed from another element): what the snapshot
 * shows. Elements an agent can act on come first.
 */
async function elementByName(tabId, text, session = null) {
  const plain = (value) => String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  const wanted = plain(text);
  const { nodes } = await send(tabId, 'Accessibility.getFullAXTree', {}, { session });
  const named = nodes.filter((node) => !node.ignored && node.backendDOMNodeId && node.role?.value !== 'StaticText');
  for (const test of [(name) => name === wanted, (name) => name.includes(wanted)]) {
    const found = named.filter((node) => test(plain(node.name?.value)));
    if (!found.length) continue;
    const actionable = found.filter((node) => !['generic', 'none', 'paragraph', 'heading', 'text'].includes(node.role?.value));
    return { target: { nodeId: (actionable[0] ?? found[0]).backendDOMNodeId, session }, count: found.length };
  }
  return null;
}

/**
 * The element showing some text: the page first, then the frames it can read, since a share sheet
 * or payment form often lives in one. Says which documents were looked in when nothing matches.
 */
async function findByText(tabId, text) {
  const looked = [];
  const skipped = [];
  const seen = new Set();
  const documents = [null, ...(frameSessions.get(tabId)?.values() ?? [])];
  for (const session of documents) {
    const where = session ? session.url || 'a frame' : 'the page';
    if (seen.has(where)) continue;
    seen.add(where);
    try {
      const found = await elementByText(tabId, text, session);
      if (found?.target) return { ...found, searched: looked, skipped };
      looked.push(where);
    } catch {
      skipped.push(where);
    }
  }
  return { target: null, count: 0, searched: looked, skipped };
}

/**
 * Where an element is on the page in viewport pixels, ready for the pointer: its own document's
 * coordinates, plus the place of every frame around it, up to the top page.
 */
async function elementCenter(tabId, target) {
  const { nodeId, session } = target;
  if (session) await bringFramesIntoView(tabId, session);
  try {
    await send(tabId, 'DOM.scrollIntoViewIfNeeded', { backendNodeId: nodeId }, { session });
  } catch {}
  let quads;
  try {
    ({ quads } = await send(tabId, 'DOM.getContentQuads', { backendNodeId: nodeId }, { session }));
  } catch {
    throw new Error('That element no longer exists. Take a new browser_snapshot.');
  }
  if (!quads?.length) throw new Error('That element is not visible on the page. Take a new browser_snapshot.');
  const quad = quads[0];
  const point = { x: (quad[0] + quad[2] + quad[4] + quad[6]) / 4, y: (quad[1] + quad[3] + quad[5] + quad[7]) / 4 };
  return session ? toTop(tabId, session, point) : point;
}

/** The window in CSS pixels: its size, device pixel ratio and scroll. The click tools' x and y, and
 * the pixels of a browser_screenshot of the visible area, are all measured in these. */
async function viewportLook(tabId) {
  const { result } = await send(tabId, 'Runtime.evaluate', {
    expression: '({ width: innerWidth, height: innerHeight, dpr: devicePixelRatio, scrollX, scrollY })',
    returnByValue: true,
  });
  return result.value ?? { width: 0, height: 0, dpr: 1, scrollX: 0, scrollY: 0 };
}

/** A point in viewport CSS pixels, checked against the window before anything is clicked there. */
async function viewportPoint(tabId, x, y, what) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error(`Give both x and y for the ${what}, in viewport pixels as browser_screenshot shows them.`);
  const { width, height } = await viewportLook(tabId);
  if (x < 0 || y < 0 || x >= width || y >= height) {
    throw new Error(`That ${what} is outside the page: the viewport is ${width}×${height} px, so x goes from 0 to ${width - 1} and y from 0 to ${height - 1}.`);
  }
  return { x, y };
}

const KEYS = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { code: 'Tab', keyCode: 9 },
  Escape: { code: 'Escape', keyCode: 27 },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 },
  Insert: { code: 'Insert', keyCode: 45 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  Home: { code: 'Home', keyCode: 36 },
  End: { code: 'End', keyCode: 35 },
  PageUp: { code: 'PageUp', keyCode: 33 },
  PageDown: { code: 'PageDown', keyCode: 34 },
  Space: { code: 'Space', keyCode: 32, text: ' ', key: ' ' },
  Shift: { code: 'ShiftLeft', keyCode: 16, modifier: 8 },
  Control: { code: 'ControlLeft', keyCode: 17, modifier: 2 },
  Alt: { code: 'AltLeft', keyCode: 18, modifier: 1 },
  Meta: { code: 'MetaLeft', keyCode: 91, modifier: 4 },
};
// F1 is key code 112, and the others follow in order.
for (let n = 1; n <= 12; n++) KEYS[`F${n}`] = { code: `F${n}`, keyCode: 111 + n };

// The DOM code and Windows key code of each single punctuation key, which a page reads to match a
// shortcut such as Meta+= or Control+,.
const PUNCTUATION = {
  '=': { code: 'Equal', keyCode: 187 },
  ',': { code: 'Comma', keyCode: 188 },
  '.': { code: 'Period', keyCode: 190 },
  '/': { code: 'Slash', keyCode: 191 },
  ';': { code: 'Semicolon', keyCode: 186 },
  "'": { code: 'Quote', keyCode: 222 },
  '[': { code: 'BracketLeft', keyCode: 219 },
  ']': { code: 'BracketRight', keyCode: 221 },
  '\\': { code: 'Backslash', keyCode: 220 },
  '-': { code: 'Minus', keyCode: 189 },
  '`': { code: 'Backquote', keyCode: 192 },
};
const MODIFIERS = { Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Cmd: 4, Command: 4, Shift: 8 };
/** The modifier bits Select All is pressed with: Control, or Meta (Command), and no Alt or Shift. */
const SELECT_ALL_MODIFIERS = [MODIFIERS.Control, MODIFIERS.Meta];
/** Keys that only exist as clipboard shortcuts in the browser, which Tabhand can't press. */
const CLIPBOARD_KEYS = {
  Paste: "Paste isn't a key Tabhand can press. Use browser_paste.",
  Copy: "Copy isn't a key Tabhand can press: Tabhand can't copy from a page.",
  Cut: "Cut isn't a key Tabhand can press: Tabhand can't cut from a page.",
};

async function pressKey(tabId, combo) {
  const parts = String(combo).split('+');
  const name = parts.pop();
  let modifiers = 0;
  for (const part of parts) {
    if (!(part in MODIFIERS)) throw new Error(`Unknown modifier "${part}". Use Alt, Control, Meta or Shift.`);
    modifiers |= MODIFIERS[part];
  }
  let event;
  // The modifiers the page sees while the key is down: a modifier key adds its own bit.
  let held = modifiers;
  if (KEYS[name]) {
    const { code, keyCode, text, key, modifier } = KEYS[name];
    held |= modifier ?? 0;
    event = { key: key ?? name, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, text };
  } else if (name.length === 1) {
    const upper = name.toUpperCase();
    const isLetter = upper >= 'A' && upper <= 'Z';
    const isDigit = upper >= '0' && upper <= '9';
    const punctuation = PUNCTUATION[name];
    event = {
      key: name,
      code: isLetter ? `Key${upper}` : isDigit ? `Digit${upper}` : punctuation?.code,
      windowsVirtualKeyCode: isLetter ? upper.charCodeAt(0) : punctuation?.keyCode ?? name.charCodeAt(0),
      text: modifiers & ~8 ? undefined : name,
    };
  } else if (CLIPBOARD_KEYS[name]) {
    throw new Error(CLIPBOARD_KEYS[name]);
  } else {
    throw new Error(`Unknown key "${name}".`);
  }
  // Chrome runs the editing a shortcut stands for in the browser, not in the page, so a key event
  // sent over the debugger selects nothing unless it names the command. The page's own keydown
  // handler still goes first, and one that cancels the key keeps the command from running.
  const commands = SELECT_ALL_MODIFIERS.includes(modifiers) && name.toLowerCase() === 'a' ? ['selectAll'] : undefined;
  await send(tabId, 'Input.dispatchKeyEvent', { type: event.text ? 'keyDown' : 'rawKeyDown', modifiers: held, ...event, commands });
  await send(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', modifiers, ...event, text: undefined });
}

/**
 * Runs on the target: the paste event a page's own handler sees, with the clipboard's text, HTML and
 * file, and then the insert a browser makes when the page leaves it to the browser. The page gets
 * the first say, as with Cmd+V; `handled` says whether it took the paste and `inserted` what
 * Tabhand put there.
 *
 * A real Chrome follows an uncancelled paste with a cancelable `beforeinput` and then an `input`,
 * both carrying the clipboard's data and the inputType "insertFromPaste". An editor that took the
 * paste from the event (Google Docs does for plain text) tells that apart from typing
 * ("insertText") and skips the insert it has already made, so the fallback gives it the same
 * sequence a browser would, and never types the text in.
 *
 * The payload crosses to the page as JSON through chrome.debugger, which drops null-valued keys, so
 * a value the caller didn't give arrives as undefined: each one is set by its type, never by
 * `!== null`, or the clipboard would carry the word "undefined" as the type it lacks.
 *
 * `plain` is what a browser would paste into a plain field, worked out before the paste: a page that
 * requires Trusted Types refuses to parse HTML for us, and this must not fail after the page has
 * already been given the event.
 */
const PASTE = `function (payload) {
  const doc = this.ownerDocument;
  const transfer = new DataTransfer();
  if (typeof payload.text === 'string') transfer.setData('text/plain', payload.text);
  if (typeof payload.html === 'string') transfer.setData('text/html', payload.html);
  if (payload.file) {
    const binary = atob(payload.file.base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    transfer.items.add(new File([bytes], payload.file.name, { type: payload.file.type }));
  }
  const paste = new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true, composed: true });
  this.dispatchEvent(paste);

  // A read-only or disabled field takes no paste, as in Chrome, where Cmd+V and Input.insertText
  // leave it as it was.
  const tag = this.tagName;
  const textField = tag === 'TEXTAREA' ||
    (tag === 'INPUT' && !['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit'].includes(this.type));
  const editable = Boolean(this.isContentEditable) || (textField && !this.readOnly && !this.disabled);
  const contenteditable = Boolean(this.isContentEditable);
  const plain = typeof payload.plain === 'string' ? payload.plain : typeof payload.text === 'string' ? payload.text : '';
  const text = typeof payload.text === 'string' ? payload.text : plain;
  const result = { handled: paste.defaultPrevented, editable, contenteditable, inserted: null };
  if (result.handled || !editable) return result;

  const beforeinput = new InputEvent('beforeinput', { inputType: 'insertFromPaste', dataTransfer: transfer, bubbles: true, cancelable: true, composed: true });
  // A page that takes the insert here has the content already, as an editor that reads a paste's
  // clipboard and the insert that follows it does.
  if (!this.dispatchEvent(beforeinput)) {
    result.handled = true;
    return result;
  }

  // The whole text goes in at the caret at once, as a paste does, and the events below are the ones
  // a browser fires around that insert: no key is pressed and nothing is typed.
  // Nodes go in at the caret of a contenteditable, replacing the selection, and the caret moves
  // after them. Building nodes rather than parsing HTML keeps this working on a page that requires
  // Trusted Types.
  const place = (fragment) => {
    const selection = doc.getSelection();
    let range = selection && selection.rangeCount ? selection.getRangeAt(0) : null;
    if (!range || !this.contains(range.commonAncestorContainer)) {
      range = doc.createRange();
      range.selectNodeContents(this);
      range.collapse(false);
    }
    range.deleteContents();
    const last = fragment.lastChild;
    range.insertNode(fragment);
    if (!last) return false;
    range.setStartAfter(last);
    range.collapse(true);
    if (selection) {
      selection.removeAllRanges();
      selection.addRange(range);
    }
    return true;
  };
  const insert = (value) => {
    if (contenteditable) {
      const fragment = doc.createDocumentFragment();
      String(value).split(/\\r?\\n/).forEach((line, index) => {
        if (index) fragment.append(doc.createElement('br'));
        if (line) fragment.append(doc.createTextNode(line));
      });
      return place(fragment);
    }
    let field = String(value);
    try {
      // A field takes no more than its maxlength, and a field type without a selection (number,
      // email) takes the text at the end, as script-set text does.
      const limit = typeof this.maxLength === 'number' ? this.maxLength : -1;
      if (limit >= 0) {
        const start = this.selectionStart ?? field.length;
        const end = this.selectionEnd ?? start;
        field = field.slice(0, Math.max(0, limit - (String(this.value).length - (end - start))));
      }
      if (!field) return false;
      this.setRangeText(field, this.selectionStart ?? String(this.value).length, this.selectionEnd ?? String(this.value).length, 'end');
    } catch {
      if (!field) return false;
      this.value = String(this.value) + field;
    }
    return true;
  };

  if (contenteditable && typeof payload.html === 'string') {
    try {
      if (doc.execCommand('insertHTML', false, payload.html)) result.inserted = 'html';
    } catch {}
  }
  if (!result.inserted && text !== '' && insert(text)) result.inserted = 'text';
  // An image alone goes into a contenteditable as an <img> holding its data, as Chrome's own paste
  // does for an image on the clipboard; a plain field has nowhere to put one.
  if (!result.inserted && contenteditable && payload.file && /^image\\//.test(payload.file.type)) {
    const image = doc.createElement('img');
    image.src = 'data:' + payload.file.type + ';base64,' + payload.file.base64;
    const fragment = doc.createDocumentFragment();
    fragment.append(image);
    if (place(fragment)) result.inserted = 'image';
  }
  if (result.inserted) {
    this.dispatchEvent(new InputEvent('input', { inputType: 'insertFromPaste', dataTransfer: transfer, bubbles: true, composed: true }));
  }
  return result;
}`;

// ---------------------------------------------------------------- commands

const PAGE_TIMING = `(() => {
  const nav = performance.getEntriesByType('navigation')[0];
  return {
    domContentLoaded: Math.round(nav?.domContentLoadedEventEnd ?? -1),
    load: Math.round(nav?.loadEventEnd ?? -1),
    readyState: document.readyState,
    visibility: document.visibilityState,
    pendingImages: [...document.images].filter((image) => !image.complete).length,
    videos: [...document.querySelectorAll('video')].map((video) => video.readyState + '/' + video.networkState + (video.paused ? '' : ' playing')),
    iframes: document.querySelectorAll('iframe').length,
  };
})()`;

const CANVAS_HINT = "This page draws on a canvas, so the outline can't show it. Use browser_screenshot and click, drag or zoom by x/y.";
/** How long the canvas look may take: one cheap call, skipped when the page is busy. */
const CANVAS_LOOK_MS = 1_000;

/** Runs in the page: the share of the window a <canvas> covers, and whether anything but the page
 * itself is painted at its centre. */
const CANVAS_LOOK = `(() => {
  const area = innerWidth * innerHeight || 1;
  let canvas = 0;
  for (const element of document.querySelectorAll('canvas')) {
    const box = element.getBoundingClientRect();
    if (!box.width || !box.height) continue;
    const shown = Math.max(0, Math.min(box.right, innerWidth) - Math.max(box.left, 0)) * Math.max(0, Math.min(box.bottom, innerHeight) - Math.max(box.top, 0));
    canvas = Math.max(canvas, shown / area);
  }
  const painted = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
  return { canvas, painted: Boolean(painted && painted !== document.body && painted !== document.documentElement) };
})()`;

async function canvasLook(tabId) {
  try {
    const { result } = await sendNow(tabId, 'Runtime.evaluate', { expression: CANVAS_LOOK, returnByValue: true }, CANVAS_LOOK_MS);
    return result.value ?? { canvas: 0, painted: false };
  } catch {
    return { canvas: 0, painted: false };
  }
}

/**
 * Attaches to a page's cross-origin frames that Chrome is not already auto-attached to. Auto-attach
 * reaches a frame's own children only once that frame's session asks, so a deep one can be a moment
 * behind; a target Chrome already attached is left alone.
 */
async function ensureFrameTargets(tabId) {
  const mainFrameId = topFrameId(tabId);
  if (!mainFrameId) return;
  let targetInfos;
  try {
    ({ targetInfos } = await send(tabId, 'Target.getTargets'));
  } catch {
    return;
  }
  const known = new Set([mainFrameId, ...[...(frameSessions.get(tabId)?.values() ?? [])].map((frame) => frame.frameId)]);
  for (const info of targetInfos) {
    if (info.type !== 'iframe' || !info.parentFrameId || !known.has(info.parentFrameId)) continue;
    if (frameByFrameId(tabId, info.targetId)) continue;
    const parent = info.parentFrameId === mainFrameId ? null : frameByFrameId(tabId, info.parentFrameId);
    if (info.parentFrameId !== mainFrameId && !parent) continue;
    if (isForeignFrameUrl(info.url)) {
      rememberForeignFrame(tabId, { frameId: info.targetId, url: info.url, parentId: parent?.sessionId });
      continue;
    }
    if (info.attached) continue;
    try {
      await send(tabId, 'Target.attachToTarget', { targetId: info.targetId, flatten: true }, { session: parent });
    } catch {}
  }
}

/**
 * Reads the documents of the page's cross-origin frames, each in its own session, and says for each
 * Iframe node in a document which frame it is. The frame a label names, its document's loader and
 * its refs travel together, so a snapshot's ref is refused once that frame has navigated.
 */
async function readFrames(tabId, topNodes) {
  const frameIds = new Map();
  const entries = new Map();
  const labels = new Map();
  const documents = new Map();

  const mapIframes = async (session, nodes) => {
    const key = session?.sessionId ?? '';
    const map = new Map();
    for (const node of nodes) {
      const role = node.role?.value;
      if (!isFrameRole(role) || !node.backendDOMNodeId) continue;
      try {
        const { node: described } = await send(tabId, 'DOM.describeNode', { backendNodeId: node.backendDOMNodeId }, { session });
        if (described.frameId) map.set(node.backendDOMNodeId, described.frameId);
      } catch {}
    }
    if (map.size) frameIds.set(key, map);
  };

  await mapIframes(null, topNodes);
  for (const frame of [...(frameSessions.get(tabId)?.values() ?? [])]) {
    try {
      const { frameTree } = await send(tabId, 'Page.getFrameTree', {}, { session: frame });
      frame.loaderId = frameTree.frame.loaderId;
      frame.url = frameTree.frame.url || frame.url;
      frame.pageLoaderId = loads.get(tabId)?.loaderId;
      const { nodes } = await send(tabId, 'Accessibility.getFullAXTree', {}, { session: frame });
      const { clickable, draggable } = await pointerElements(tabId, frame);
      documents.set(frame.sessionId, { nodes, clickable, draggable, url: frame.url });
      labels.set(frameLabel(tabId, frame.frameId), { frameId: frame.frameId, loaderId: frame.loaderId });
      await mapIframes(frame, nodes);
    } catch {
      documents.set(frame.sessionId, { error: "this frame couldn't be read", url: frame.url });
    }
  }

  const addEntry = (parentKey, frameId, entry) => {
    let byFrame = entries.get(parentKey);
    if (!byFrame) entries.set(parentKey, (byFrame = new Map()));
    byFrame.set(frameId, entry);
  };
  for (const frame of frameSessions.get(tabId)?.values() ?? []) {
    const document = documents.get(frame.sessionId);
    const parentKey = frameParentKey(frame);
    if (document?.error) addEntry(parentKey, frame.frameId, { error: document.error, url: document.url });
    else if (document) {
      addEntry(parentKey, frame.frameId, {
        label: frameLabel(tabId, frame.frameId),
        nodes: document.nodes,
        clickable: document.clickable,
        draggable: document.draggable,
        sessionKey: frame.sessionId,
        url: frame.url,
      });
    }
  }
  for (const frame of lostFrames.get(tabId)?.values() ?? []) {
    if (!frameByFrameId(tabId, frame.frameId)) addEntry(frameParentKey(frame), frame.frameId, { error: "this frame isn't attached any more", url: frame.url });
  }
  for (const frame of foreignFrames.get(tabId)?.values() ?? []) {
    if (!frameByFrameId(tabId, frame.frameId)) addEntry(frameParentKey(frame), frame.frameId, { error: "another extension's frame, so Tabhand can't read inside it", url: frame.url });
  }
  return { frameIds, entries, labels };
}

/**
 * The outline a page gets, plus a line for a page that draws itself on a canvas (Figma, FigJam, a
 * map, a virtualised grid), which the accessibility tree barely describes. A page whose canvas
 * covers most of the window counts as drawn: its picture is the content, not an empty app.
 */
async function takeSnapshot(tabId, narrow = {}, links = false) {
  const page = loads.get(tabId);
  const loaderId = page?.loaderId;
  await ensureFrameTargets(tabId);
  const { nodes } = await send(tabId, 'Accessibility.getFullAXTree');
  const { clickable, draggable } = await pointerElements(tabId);
  const frames = await readFrames(tabId, nodes);
  const { outline, drawn, refs } = renderSnapshot(nodes, { clickable, draggable, frames, links }, narrow);
  const look = await canvasLook(tabId);
  // A narrowed outline is short by design, so only a whole page's short outline says the tree is thin.
  const thin = !narrow.find && !narrow.interactiveOnly && outline.split('\n').filter((line) => line.trim()).length <= 2;
  const hint = look.canvas >= 0.5 || (thin && look.painted) ? `\n\n${CANVAS_HINT}` : '';
  // Reading takes a round trip or two: if the page changed meanwhile, these refs are another document's.
  if (page && loads.get(tabId) === page && page.loaderId === loaderId) rememberRefs(tabId, loaderId, outline, frames.labels, refs);
  return { outline: `${outline}${hint}`, drawn: drawn || look.canvas >= 0.5 };
}

/** How long a page that has loaded but drawn nothing gets to draw before it is said to show nothing. */
const EMPTY_WAIT_MS = 5_000;

/**
 * The page's outline, once its app has drawn something. Until an app renders its first data, the
 * accessibility tree of a loaded page is empty: read it again for a few seconds, and take what the
 * last read has if nothing ever appears.
 */
async function drawnSnapshot(tabId, narrow, last, links) {
  for (const until = Date.now() + EMPTY_WAIT_MS; Date.now() < until; ) {
    await sleep(250);
    const reading = takeSnapshot(tabId, narrow, links);
    const page = await Promise.race([reading, sleep(Math.max(1, until - Date.now())).then(() => null)]);
    if (page === null) {
      reading.catch(() => {});
      return last;
    }
    if (page.drawn) return page;
    last = page;
  }
  return last;
}

const handlers = {
  async open_tab(sessionId, label, { url }, theme, look, cwd) {
    const target = url ? normalizeUrl(url) : null;
    const session = sessionFor(sessionId, label, theme, look, cwd);
    const windowId = await pickWindow(session);
    session.windowId = windowId;
    // Time each step; a slow open gets recorded in diagnostics with the step that stalled.
    const timings = {};
    let mark = Date.now();
    const timed = async (name, work) => {
      const result = await work();
      timings[name] = Date.now() - mark;
      mark = Date.now();
      return result;
    };
    const tab = await timed('create', () => chrome.tabs.create({ windowId, url: 'about:blank', active: false }));
    // Pages think the user is watching (so they keep rendering) and may autoplay; keep them quiet.
    chrome.tabs.update(tab.id, { muted: true }).catch(() => {});
    session.tabIds.push(tab.id);
    lastUsed.set(tab.id, Date.now());
    await save();
    await timed('group', async () => {
      await addToGroup(session, tab.id, windowId);
      await save();
    });
    await timed('attach', () => attachForOpen(tab.id));
    // A load that fails names the tab it was for, so the error can be explained by where the tab ended up.
    const { loading = false } = target
      ? await timed('load', () => navigate(tab.id, target)).catch((error) => {
          throw Object.assign(error, { tabId: tab.id });
        })
      : {};
    // A page still loading would hold the cursor up until it arrives, which can be minutes.
    if (!cursorPresent(tab.id)) {
      if (loading) presentCursor(tab.id).catch(() => {});
      else await timed('cursor', () => presentCursor(tab.id));
    }
    const total = Object.values(timings).reduce((sum, ms) => sum + ms, 0);
    if (total > 5_000) noteIssue({ kind: 'slow-open', tabId: tab.id, timings });
    return { ...(await describe(tab.id)), ...(loading ? { loading, requested: target } : {}) };
  },

  // A tab an earlier session left: the bridge checked that its agent is gone and this session's is here.
  async adopt_tab(sessionId, label, { tabId }, theme, look, cwd) {
    const owner = sessionEntryOfTab(tabId);
    if (!owner || owner[0] === sessionId) throw new Error(`Tab ${tabId} isn't another session's, so it can't be taken over.`);
    if (owner[1].paused) throw new Error("That tab belongs to a session the user paused, so it can't be taken over.");
    let tab;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch {
      throw new Error('That tab was closed.');
    }
    const session = sessionFor(sessionId, label, theme, look, cwd);
    owner[1].tabIds = owner[1].tabIds.filter((id) => id !== tabId);
    if (!owner[1].tabIds.length) delete sessions[owner[0]];
    if (!session.tabIds.includes(tabId)) session.tabIds.push(tabId);
    lastUsed.set(tabId, Date.now());
    await save();
    await addToGroup(session, tabId, tab.windowId);
    await save();
    return { ...(await describe(tabId)), adopted: true };
  },

  async navigate(sessionId, _label, { tabId, url }) {
    await ownedTab(sessionId, tabId);
    const target = normalizeUrl(url);
    const { loading } = await navigate(tabId, target);
    return { ...(await describe(tabId)), ...(loading ? { loading, requested: target } : {}) };
  },

  async reload(sessionId, _label, { tabId, ignoreCache }) {
    await ownedTab(sessionId, tabId);
    const { loading } = await reload(tabId, ignoreCache);
    return { ...(await describe(tabId)), ...(loading ? { loading } : {}) };
  },

  async snapshot(sessionId, _label, { tabId, find, interactiveOnly, links }) {
    await ownedTab(sessionId, tabId);
    const narrow = { find: typeof find === 'string' && find.trim() ? find.trim() : undefined, interactiveOnly: Boolean(interactiveOnly) };
    const showLinks = Boolean(links);
    // Chrome holds the outline of a page whose server hasn't answered until it does.
    const reading = takeSnapshot(tabId, narrow, showLinks);
    const first = await Promise.race([reading, sleep(SNAPSHOT_WAIT_MS).then(() => null)]);
    if (first === null) {
      reading.catch(() => {});
      return { ...(await describe(tabId)), snapshot: '(The page is still loading and has nothing to read yet. Take another snapshot in a few seconds.)', narrowed: true, loading: true, links: showLinks };
    }
    // A page that has loaded can still be drawing its first screen; see drawnSnapshot.
    const page = first.drawn ? first : await drawnSnapshot(tabId, narrow, first, showLinks);
    if (!page.drawn) {
      return {
        ...(await describe(tabId)),
        snapshot: '(The page has loaded but shows nothing yet; its app may still be drawing. Take another snapshot in a few seconds.)',
        narrowed: Boolean(narrow.find || narrow.interactiveOnly),
        links: showLinks,
      };
    }
    return { ...(await describe(tabId)), snapshot: page.outline, narrowed: Boolean(narrow.find || narrow.interactiveOnly), links: showLinks };
  },

  async click(sessionId, _label, { tabId, ref, text, x, y, debugCursor, button = 'left', double = false }) {
    await ownedTab(sessionId, tabId);
    if (button !== 'left' && button !== 'right') throw new Error('button must be left or right.');
    if ((x !== undefined || y !== undefined) && (ref || text)) throw new Error('Give either a ref or text, or x and y, not both.');
    const point = x !== undefined || y !== undefined ? await viewportPoint(tabId, x, y, 'click point') : null;
    // Choosing a dropdown option and following a link into a new tab are things only a plain click does.
    const plain = button === 'left' && !double;
    const notes = [];
    const target = point ? null : await targetElement(tabId, { ref, text }, 'clicked', notes);
    const noted = (result) => (notes.length ? { ...result, notes } : result);
    const { node } = target ? await send(tabId, 'DOM.describeNode', { backendNodeId: target.nodeId }, { session: target.session }).catch(() => ({ node: {} })) : { node: {} };
    if (plain && node.nodeName === 'OPTION') {
      await cursorOnto(tabId, sessionId, await dropdownOf(tabId, target), { click: true });
      const chose = await chooseOption(tabId, target);
      if (chose !== null) return noted({ ...(await describe(tabId)), navigated: false, chose, opened: await takeOpened(tabId) });
    }
    const at = point ?? (await elementCenter(tabId, target));
    await showCursor(tabId, sessionId, at.x, at.y, { click: true, animate: debugCursor || undefined });
    // A link into a new tab gets opened by Tabhand, in the background. Clicking it would have
    // Chrome bring its window to the front, even from a background tab, over whatever the user is in.
    const link = plain && target ? await newTabLink(tabId, target) : null;
    if (link && /^https?:/i.test(link)) {
      const { windowId, index } = await chrome.tabs.get(tabId);
      expectedOpens.push({ openerTabId: tabId, url: link, at: Date.now() });
      await chrome.tabs.create({ url: link, active: false, windowId, index: index + 1, openerTabId: tabId });
      await waitUntil(() => openedBy.has(tabId), 2_000);
      return noted({ ...(await describe(tabId)), navigated: false, opened: await takeOpened(tabId) });
    }
    // Other links into a new tab get the Cmd/Ctrl-click treatment, so Chrome opens them in the background.
    if (link) expectedOpens.push({ openerTabId: tabId, url: link, at: Date.now() });
    const modifiers = link ? await backgroundTabModifier : 0;
    const settle = watchNavigation(tabId);
    await pressAt(tabId, at.x, at.y, { modifiers, button, double });
    const navigated = await settle();
    return noted({ ...(await describe(tabId)), navigated, opened: await takeOpened(tabId) });
  },

  // Moves the pointer onto an element or point and leaves it there, for controls that only show
  // while the pointer is over something (a delete button on an image). Returns a fresh snapshot.
  async hover(sessionId, _label, { tabId, ref, text, x, y }) {
    await ownedTab(sessionId, tabId);
    if ((x !== undefined || y !== undefined) && (ref || text)) throw new Error('Give either a ref or text, or x and y, not both.');
    const point = x !== undefined || y !== undefined ? await viewportPoint(tabId, x, y, 'hover point') : null;
    if (!point && (ref === undefined || ref === null || ref === '') && !text) throw new Error('Give the ref of the element to hover, from browser_snapshot, its text, or x and y.');
    const notes = [];
    const target = point ? null : await targetElement(tabId, { ref, text }, 'hovered', notes);
    const at = point ?? (await elementCenter(tabId, target));
    await showCursor(tabId, sessionId, at.x, at.y);
    // A short approach, so pages that wait for the pointer to travel in (menus that look at the
    // mouse's direction, mouseenter after a mousemove) see it arrive rather than appear.
    await send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x - 3, y: at.y - 3 });
    await send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y });
    // Hover menus often fade in, or wait a beat before opening, and cards (a link preview, a user's
    // profile) ask a server for their contents first.
    await settledAfterHover(tabId);
    return { ...(await describe(tabId)), snapshot: (await takeSnapshot(tabId)).outline, ...(notes.length ? { notes } : {}) };
  },

  // Presses on one element or point and lets go on another. See dragFrom for what pages see.
  async drag(sessionId, _label, { tabId, fromRef, fromText, toRef, toText, x, y, toX, toY }) {
    await ownedTab(sessionId, tabId);
    const missing = (ref, text) => (ref === undefined || ref === null || ref === '') && !text;
    if ((x !== undefined || y !== undefined) && (fromRef || fromText)) throw new Error('Give either the ref of the element to drag (or its text), or x and y, not both.');
    if ((toX !== undefined || toY !== undefined) && (toRef || toText)) throw new Error('Give either the ref of the element to drop on (or its text), or toX and toY, not both.');
    const start = x !== undefined || y !== undefined ? await viewportPoint(tabId, x, y, "drag's start point") : null;
    const end = toX !== undefined || toY !== undefined ? await viewportPoint(tabId, toX, toY, "drag's drop point") : null;
    if (!start && missing(fromRef, fromText)) throw new Error('Give the ref of the element to drag, from browser_snapshot, its text, or x and y.');
    if (!end && missing(toRef, toText)) throw new Error('Give the ref of the element to drop it on, from browser_snapshot, its text, or toX and toY.');
    const notes = [];
    const source = start ? null : await targetElement(tabId, { ref: fromRef, text: fromText }, 'dragged', notes);
    const destination = end ?? (await targetElement(tabId, { ref: toRef, text: toText }, 'dropped on', notes));
    const sourceName = start ? null : await nameOf(tabId, source, fromText);
    const destinationName = end ? null : await nameOf(tabId, destination, toText);
    // Only the source is scrolled to: the destination, if out of sight, is scrolled to while the item is held.
    const from = start ?? (await elementCenter(tabId, source));
    const before = source ? await placeOf(tabId, source) : null;
    const watching = await watched(tabId);
    await showCursor(tabId, sessionId, from.x, from.y, { click: true });
    // While the user watches, the cursor glides over as the item is dragged.
    let glide = Promise.resolve();
    const settle = watchNavigation(tabId);
    const { native, reached } = await dragFrom(tabId, from, destination, {
      paceMs: watching ? 45 : 16,
      onGlide: (to) => { glide = showCursor(tabId, sessionId, to.x, to.y); },
    });
    await glide;
    const navigated = await settle();
    if (!reached) notes.push('Could not scroll the drop target into view while dragging, so the item was let go as near as it could get.');
    const quoted = (name) => (name ? `"${name}"` : 'the element');
    let said = start
      ? end
        ? `Dragged from (${x}, ${y}) to (${toX}, ${toY}).`
        : `Dragged from (${x}, ${y}) onto ${quoted(destinationName)}.`
      : end
        ? `Dragged ${quoted(sourceName)} onto (${toX}, ${toY}).`
        : `Dragged ${quoted(sourceName)} onto ${quoted(destinationName)}.`;
    // Tell the agent what changed, if the page shows it: where the dragged element ended up. Pages
    // that keep their lists in state redraw a moment after the button is let go.
    if (source) {
      let after = await placeOf(tabId, source);
      for (let wait = 0; wait < 5 && before && after?.connected && after.index === before.index && after.count === before.count; wait++) {
        await sleep(100);
        after = await placeOf(tabId, source);
      }
      if (!after?.connected) said += ' The page redrew the area; take a new snapshot to see the result.';
      else if (before && (after.index !== before.index || after.count !== before.count)) said += ` It moved from position ${before.index + 1} of ${before.count} to ${after.index + 1} of ${after.count} among its siblings.`;
      else said += ' It is in the same place among its siblings; take a new snapshot to see whether the page changed.';
    }
    return { ...(await describe(tabId)), navigated, dragged: said, nativeDrag: native, opened: await takeOpened(tabId), ...(notes.length ? { notes } : {}) };
  },

  // Files arrive in pieces: messages to an extension are capped at 1 MB.
  async upload_part(sessionId, _label, { uploadId, file, data }) {
    for (const [id, upload] of uploads) if (Date.now() - upload.at > 10 * 60_000) uploads.delete(id);
    const upload = uploads.get(uploadId) ?? { sessionId, at: Date.now(), files: [] };
    if (upload.sessionId !== sessionId) throw new Error('Unknown upload.');
    (upload.files[file] ??= []).push(data);
    uploads.set(uploadId, upload);
    return {};
  },

  async upload_files(sessionId, _label, { tabId, ref, uploadId, files }) {
    const upload = uploads.get(uploadId);
    uploads.delete(uploadId);
    if (upload && upload.sessionId !== sessionId) throw new Error('Unknown upload.');
    await ownedTab(sessionId, tabId);
    const target = await refTarget(tabId, ref);
    const settle = watchNavigation(tabId);
    // A file field takes the files directly. Anything else is a button that opens a file picker:
    // click it with the picker intercepted (no system dialog) and use the field it was for.
    const field = (await isFileField(tabId, target)) ? target : await fileFieldFromPicker(tabId, sessionId, target);
    const { object } = await send(tabId, 'DOM.resolveNode', { backendNodeId: field.nodeId }, { session: field.session });
    const payload = files.map((file, index) => ({ ...file, base64: (upload?.files[index] ?? []).join('') }));
    // A big file takes as long as it takes in the page: only the agent's cap bounds this one.
    const { exceptionDetails } = await send(tabId, 'Runtime.callFunctionOn', {
      objectId: object.objectId,
      functionDeclaration: ATTACH_FILES,
      arguments: [{ value: payload }],
    }, { patient: true, session: field.session });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description?.split('\n')[0] ?? exceptionDetails.text);
    const navigated = await settle();
    return { ...(await describe(tabId)), navigated, opened: await takeOpened(tabId) };
  },

  async type(sessionId, _label, { tabId, ref, text, submit, clear }) {
    await ownedTab(sessionId, tabId);
    const settle = watchNavigation(tabId);
    let target = null;
    if (ref !== undefined && ref !== null && ref !== '') {
      target = await refTarget(tabId, ref);
      const { node } = await send(tabId, 'DOM.describeNode', { backendNodeId: target.nodeId }, { session: target.session }).catch(() => ({ node: {} }));
      if (node.nodeName === 'SELECT') await cursorOnto(tabId, sessionId, target, { click: true });
      const chose = await chooseOption(tabId, target, text);
      if (chose !== null) {
        const navigated = await settle();
        return { ...(await describe(tabId)), navigated, chose, opened: await takeOpened(tabId) };
      }
      const { x, y } = await elementCenter(tabId, target);
      await showCursor(tabId, sessionId, x, y, { click: true });
      await send(tabId, 'DOM.focus', { backendNodeId: target.nodeId }, { session: target.session }).catch(() => {});
      // Some fields only take the focus from a real click. Typing without it would land in
      // whatever field had the focus before.
      if (!(await hasFocus(tabId, target))) await pressAt(tabId, x, y);
      if (!(await hasFocus(tabId, target))) {
        throw new Error("That element didn't take the cursor, so nothing was typed. Pick a text field from a new browser_snapshot.");
      }
    }
    // Without a ref the text goes wherever the focus is, which may be inside a frame.
    const focused = target ? null : await focusedTarget(tabId);
    if (clear) {
      const field = target ?? focused;
      if (!field) throw new Error("Nothing has the focus in that tab, so there's no field to clear. Pass the ref of a field from browser_snapshot, or click it first.");
      await selectContents(tabId, field);
      if (!text) await pressKey(tabId, 'Backspace');
    }
    const typingIn = target?.session ?? focused?.session ?? null;
    if (text) await insertText(tabId, String(text), typingIn);
    if (submit) await pressKey(tabId, 'Enter');
    const navigated = await settle();
    // After Enter a page may well empty the field (a chat box, a search), so only check without it.
    const notes = text && !submit && !navigated ? await typedNotes(tabId, String(text), typingIn) : [];
    return { ...(await describe(tabId)), navigated, opened: await takeOpened(tabId), ...(notes.length ? { notes } : {}) };
  },

  // A paste the page's own handler sees, as Cmd+V would give it. A handler that doesn't call
  // preventDefault leaves the insert to the browser, so Tabhand does it, as Chrome would.
  async paste(sessionId, _label, { tabId, ref, text, html, plain: fallback, uploadId, file }) {
    await ownedTab(sessionId, tabId);
    const pasted = { text: typeof text === 'string' ? text : null, html: typeof html === 'string' ? html : null };
    if (pasted.text === null && pasted.html === null && !file) throw new Error('Give text, html or a file to paste.');
    // Taken even if the target turns out wrong, so a failed paste never leaves its file in memory.
    const upload = uploadId ? uploads.get(uploadId) : null;
    if (uploadId) uploads.delete(uploadId);
    if (upload && upload.sessionId !== sessionId) throw new Error('Unknown upload.');
    let target;
    if (ref !== undefined && ref !== null && ref !== '') {
      target = await refTarget(tabId, ref);
      const { x, y } = await elementCenter(tabId, target);
      await showCursor(tabId, sessionId, x, y, { click: true });
      await send(tabId, 'DOM.focus', { backendNodeId: target.nodeId }, { session: target.session }).catch(() => {});
      if (!(await hasFocus(tabId, target))) await pressAt(tabId, x, y);
      if (!(await hasFocus(tabId, target))) {
        throw new Error("That element didn't take the cursor, so nothing was pasted. Pick a field or editor from a new browser_snapshot.");
      }
    } else {
      target = await focusedTarget(tabId);
      if (!target) throw new Error("Nothing has the focus in that tab, so there's nowhere to paste. Pass the ref of a field or editor from browser_snapshot, or click it first.");
      await cursorOnto(tabId, sessionId, target);
    }
    const payload = { ...pasted, plain: typeof fallback === 'string' ? fallback : null, file: file ? { ...file, base64: (upload?.files[0] ?? []).join('') } : null };
    const settle = watchNavigation(tabId);
    const { object } = await send(tabId, 'DOM.resolveNode', { backendNodeId: target.nodeId }, { session: target.session });
    const { result, exceptionDetails } = await send(tabId, 'Runtime.callFunctionOn', {
      objectId: object.objectId,
      functionDeclaration: PASTE,
      arguments: [{ value: payload }],
      returnByValue: true,
    }, { patient: true, session: target.session });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description?.split('\n')[0] ?? exceptionDetails.text);
    const { handled, editable, inserted } = result.value;
    const navigated = await settle();
    let field;
    if (editable) {
      try {
        const { result: held } = await send(tabId, 'Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: ELEMENT_FIELD, returnByValue: true }, { session: target.session });
        const { text: value, password } = held.value;
        // A hidden scratch field holds zero-width characters (Google Docs keeps its typing in one),
        // which say nothing to an agent that can't see the page, so the note is left out.
        if (!password && !NO_VISIBLE_TEXT.test(value)) field = value.length > 200 ? `${value.slice(0, 200)}…` : value;
      } catch {}
    }
    return {
      ...(await describe(tabId)),
      navigated,
      opened: await takeOpened(tabId),
      handled,
      inserted,
      ...(field !== undefined ? { field } : {}),
    };
  },

  async press_key(sessionId, _label, { tabId, key }) {
    await ownedTab(sessionId, tabId);
    await cursorOnto(tabId, sessionId, await focusedTarget(tabId));
    const settle = watchNavigation(tabId);
    await pressKey(tabId, key);
    const navigated = await settle();
    return { ...(await describe(tabId)), navigated, opened: await takeOpened(tabId) };
  },

  async handle_dialog(sessionId, _label, { tabId, accept, text }) {
    await ownedTab(sessionId, tabId, { debug: false });
    const dialog = dialogs.get(tabId);
    if (!dialog) throw new Error('No dialog is waiting in that tab.');
    const settle = watchNavigation(tabId);
    try {
      await attach(tabId);
      const session = dialog.sessionId ? frameBySession(tabId, dialog.sessionId) : null;
      await send(tabId, 'Page.handleJavaScriptDialog', { accept: accept !== false, ...(text !== undefined ? { promptText: String(text) } : {}) }, { session });
    } catch (error) {
      if (error instanceof AgentPaused) throw error;
      // Already answered, most likely by the user in Chrome.
      dialogs.delete(tabId);
      return { ...(await describe(tabId)), notes: ['That dialog was already closed. Take a new snapshot.'] };
    }
    dialogs.delete(tabId);
    const navigated = await settle();
    return { ...(await describe(tabId)), navigated, opened: await takeOpened(tabId) };
  },

  async scroll(sessionId, _label, { tabId, direction = 'down', amount = 600, zoom, x, y }) {
    await ownedTab(sessionId, tabId);
    if (zoom !== undefined) {
      if (zoom !== 'in' && zoom !== 'out') throw new Error('zoom must be in or out.');
      let at;
      if (x !== undefined || y !== undefined) at = await viewportPoint(tabId, x, y, 'zoom point');
      else {
        const { width, height } = await viewportLook(tabId);
        at = { x: width / 2, y: height / 2 };
      }
      // A trackpad pinch reaches the page as a wheel turn with Control held, which canvas apps
      // (Figma, FigJam, Miro, a map) zoom around the pointer for.
      await turnWheelAt(tabId, at, 0, zoom === 'in' ? -ZOOM_WHEEL : ZOOM_WHEEL, { modifiers: 2 });
      await sleep(250);
      return { ...(await describe(tabId)), zoom, at };
    }
    const { cssVisualViewport } = await send(tabId, 'Page.getLayoutMetrics');
    const at = { x: cssVisualViewport.clientWidth / 2, y: cssVisualViewport.clientHeight / 2 };
    const delta = Math.max(1, Math.min(Number(amount) || 600, 10_000));
    await turnWheelAt(tabId, at, 0, direction === 'up' ? -delta : delta);
    await new Promise((resolve) => setTimeout(resolve, 250));
    const scrolled = await send(tabId, 'Runtime.evaluate', {
      expression: '({ y: Math.round(scrollY), max: Math.round(document.documentElement.scrollHeight - innerHeight) })',
      returnByValue: true,
    });
    return { ...(await describe(tabId)), scroll: scrolled.result.value };
  },

  async screenshot(sessionId, _label, { tabId, fullPage, keepCursor }) {
    await ownedTab(sessionId, tabId);
    const params = { format: 'jpeg', quality: 80 };
    let width;
    let height;
    if (fullPage) {
      const { cssContentSize } = await send(tabId, 'Page.getLayoutMetrics');
      width = Math.ceil(cssContentSize.width);
      height = Math.min(Math.ceil(cssContentSize.height), 8000);
      params.captureBeyondViewport = true;
      params.clip = { x: 0, y: 0, width, height, scale: 1 };
    } else {
      // One image pixel per CSS pixel of the visible area, so a point in the image is the point
      // browser_click, browser_hover, browser_drag and browser_scroll take as x and y.
      const { width: cssWidth, height: cssHeight, dpr, scrollX, scrollY } = await viewportLook(tabId);
      width = Math.round(cssWidth);
      height = Math.round(cssHeight);
      params.clip = { x: scrollX, y: scrollY, width, height, scale: 1 / (dpr || 1) };
    }
    if (!keepCursor) await setCursorHidden(tabId, true);
    try {
      const { data } = (await windows.isWindows) ? await windows.captureScreenshot(send, tabId, params) : await send(tabId, 'Page.captureScreenshot', params);
      return { ...(await describe(tabId)), mimeType: 'image/jpeg', data, width, height, viewport: !fullPage };
    } finally {
      if (!keepCursor) await setCursorHidden(tabId, false);
    }
  },

  async diagnostics(sessionId, _label, { tabId } = {}) {
    // For tests: who owns the active tab in each window, how many groups the session's tabs are in,
    // and where the agent's cursor is in a tab. No URLs or titles.
    const session = sessions[sessionId];
    const agentTabs = new Set(Object.values(sessions).flatMap((s) => s.tabIds));
    const windows = await chrome.windows.getAll({ populate: true, windowTypes: ['normal', 'popup'] });
    return {
      windows: windows.map((window) => {
        const active = window.tabs.find((tab) => tab.active);
        const owner = !active
          ? 'none'
          : session?.tabIds.includes(active.id)
            ? 'this-session'
            : agentTabs.has(active.id)
              ? 'other-agent'
              : 'user';
        return { type: window.type, focused: window.focused, tabs: window.tabs.length, activeTab: owner };
      }),
      sessionTabs: session?.tabIds.length ?? 0,
      stuck: [...stuckTabs.keys()],
      sessionGroups: new Set(
        (await Promise.all((session?.tabIds ?? []).map((id) => chrome.tabs.get(id).then((tab) => tab.groupId, () => -1)))).filter((id) => id !== -1),
      ).size,
      cursor: Number.isInteger(tabId) && session?.tabIds.includes(tabId) ? (cursorPos.get(tabId) ?? null) : undefined,
      issues,
      version: chrome.runtime.getManifest().version,
    };
  },

  async timing(sessionId, _label, { tabId }) {
    // For tests: the page's own load timing, to tell a slow page from a slow bridge.
    await ownedTab(sessionId, tabId);
    const { result } = await send(tabId, 'Runtime.evaluate', { expression: PAGE_TIMING, returnByValue: true });
    return result.value;
  },

  async simulate_detach(sessionId, _label, { tabId, reason = 'canceled_by_user' }) {
    // For tests: Chrome for Testing never takes its debugging bar away by itself. An extension's own
    // detach fires no onDetach, so do what Chrome does when the bar goes: let go, then handle it.
    await ownedTab(sessionId, tabId, { debug: false });
    await chrome.debugger.detach({ tabId }).catch((error) => {
      // Nothing to take away, which is where a step after a close starts from anyway.
      if (!looksDetached(error)) throw error;
    });
    await onDebuggerDetach({ tabId }, String(reason));
    return { detached: tabId, reason };
  },

  async baseline_timing(_sessionId, _label, { url }) {
    // For tests: load a page in a plain background tab with no debugger, cursor or badge.
    const started = Date.now();
    const tab = await chrome.tabs.create({ url: normalizeUrl(url), active: false });
    try {
      await new Promise((resolve) => {
        const done = (tabId, change) => {
          if (tabId === tab.id && change.status === 'complete') finish();
        };
        const finish = () => {
          chrome.tabs.onUpdated.removeListener(done);
          resolve();
        };
        chrome.tabs.onUpdated.addListener(done);
        setTimeout(finish, 30_000);
      });
      const elapsed = Date.now() - started;
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => {
          const nav = performance.getEntriesByType('navigation')[0];
          return { domContentLoaded: Math.round(nav?.domContentLoadedEventEnd ?? -1), load: Math.round(nav?.loadEventEnd ?? -1) };
        },
      });
      return { elapsed, ...result };
    } finally {
      await chrome.tabs.remove(tab.id).catch(() => {});
    }
  },

  async list_tabs(sessionId) {
    const session = sessions[sessionId];
    const tabs = [];
    for (const tabId of session?.tabIds ?? []) {
      try {
        tabs.push(await describe(tabId));
      } catch {}
    }
    // Tabs other sessions of Tabhand opened, each with its session. Whether that session's agent is
    // still connected is only known to the bridge, which offers the ones whose agent is gone and
    // decides if they can be taken over. Only tabs in a session's record are named: the user's own
    // tabs and tab groups are in no session, so they never appear.
    const left = [];
    for (const [id, other] of Object.entries(sessions)) {
      // A paused agent's tabs are not up for taking over: the user stopped that agent, not the tabs.
      if (id === sessionId || other.paused) continue;
      for (const tabId of other.tabIds) {
        try {
          left.push({ ...(await describe(tabId)), sessionId: id });
        } catch {}
      }
    }
    // A paused agent still sees its own tabs, and is told why every step fails (the bridge adds the note).
    if (session?.paused) return { tabs, left: [], agentPaused: true };
    return { tabs, left };
  },

  async reload_extension() {
    // Lets `tabhand reload` pick up new code from disk without a trip to chrome://extensions.
    setTimeout(() => chrome.runtime.reload(), 200);
    return { reloading: true };
  },

  async close_tab(sessionId, _label, { tabId }) {
    await ownedTab(sessionId, tabId, { debug: false });
    await closeTab(tabId);
    return { closed: tabId };
  },
};
