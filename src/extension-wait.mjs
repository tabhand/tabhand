// The wait at the end of `tabhand setup` for the extension to connect, and what setup says when
// it does or doesn't. Kept apart from setup.mjs so the logic runs without a browser.

import { STORE_URL } from './paths.mjs';

/** Whether setup is run by a person at a terminal, the only time it waits unless asked to. */
export const interactive = (stdin = process.stdin, stdout = process.stdout) => Boolean(stdin.isTTY && stdout.isTTY);

/**
 * Whether setup waits for the extension: as asked (`--wait`, `--no-wait`), and otherwise only for
 * a person at a terminal, so agents, CI and scripts that run it are never held up.
 */
export const shouldWait = (asked, terminal = interactive()) => asked ?? terminal;

/** "Claude Code", "Claude Code and Codex", "Claude Code, Codex and Cursor". */
const names = (agents) => (agents.length < 2 ? agents.join('') : `${agents.slice(0, -1).join(', ')} and ${agents.at(-1)}`);

/** The agents the connected line names before it counts the rest, so it never wraps. */
const NAMED = 3;

/** The line printed the moment the extension connects. */
export const connectedLine = (agents) => {
  const ready = !agents.length
    ? 'your agents once you add Tabhand to one'
    : agents.length <= NAMED
      ? names(agents)
      : `${agents.slice(0, NAMED).join(', ')} and ${agents.length - NAMED} more`;
  return `✓ Extension connected — ready in ${ready}`;
};

/** What to do next when setup stops waiting before the extension connected. */
export const nextStepLine = (how = 'timeout', url = STORE_URL) =>
  `Not connected yet${how === 'timeout' ? ' (stopped waiting)' : ''}. Add the extension from ${url} and it connects on its own; \`tabhand status\` checks.`;

/**
 * Polls until connected() says yes or timeoutMs passes. Resolves 'connected' or 'timeout'. Nothing
 * here catches Ctrl-C, so it ends the process as it does anywhere else.
 */
export async function waitForConnection(connected, { timeoutMs, everyMs = 1000, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), clock = Date.now } = {}) {
  const deadline = clock() + timeoutMs;
  while (clock() < deadline) {
    if (await connected()) return 'connected';
    await sleep(everyMs);
  }
  return 'timeout';
}
