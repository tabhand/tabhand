// The wait at the end of `tabhand setup` for the extension to connect, without a browser: the line
// printed when it connects, the next step when it doesn't, polling until the deadline, and that
// setup only waits for a person at a terminal (or when asked with --wait), never in scripts and CI.
//
//   node test/setup-wait.mjs

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectedLine, interactive, nextStepLine, shouldWait, waitForConnection } from '../src/extension-wait.mjs';
import { STORE_URL } from '../src/paths.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};

check('connected line names one agent', connectedLine(['Claude Code']) === '✓ Extension connected — ready in Claude Code', connectedLine(['Claude Code']));
check('connected line names two agents', connectedLine(['Claude Code', 'Codex']) === '✓ Extension connected — ready in Claude Code and Codex', connectedLine(['Claude Code', 'Codex']));
check('connected line names three agents', connectedLine(['Claude Code', 'Codex', 'Cursor']) === '✓ Extension connected — ready in Claude Code, Codex and Cursor');
{
  const many = connectedLine(['Claude Code', 'Codex', 'OpenCode', 'Cursor', 'Copilot CLI', 'Amp', 'Factory Droid', 'Gemini CLI', 'Zed', 'Cline']);
  check('connected line sums up more than three agents', many === '✓ Extension connected — ready in Claude Code, Codex, OpenCode and 7 more', many);
  const four = connectedLine(['Claude Code', 'Codex', 'Cursor', 'Zed']);
  check('connected line counts one more agent', four === '✓ Extension connected — ready in Claude Code, Codex, Cursor and 1 more', four);
}
check('connected line copes with no agent added', /^✓ Extension connected — ready in your agents/.test(connectedLine([])), connectedLine([]));
check('next step gives the Chrome Web Store address', nextStepLine().includes(STORE_URL) && nextStepLine().includes('tabhand status'), nextStepLine());
check('next step says when it stopped waiting', nextStepLine('timeout').includes('stopped waiting') && !nextStepLine('enter').includes('stopped waiting'));

check('a terminal needs both ends', interactive({ isTTY: true }, { isTTY: true }) && !interactive({ isTTY: true }, {}) && !interactive({}, { isTTY: true }) && !interactive({}, {}));
check('waits for a person at a terminal by default', shouldWait(undefined, true) === true);
check('never waits by default in scripts and CI', shouldWait(undefined, false) === false);
check('--wait waits anywhere, --no-wait nowhere', shouldWait(true, false) === true && shouldWait(false, true) === false);

// A clock the test moves by hand: sleeping a second moves it a second.
const fakeTime = () => {
  let at = 0;
  return { clock: () => at, sleep: async (ms) => void (at += ms) };
};
{
  const time = fakeTime();
  let polls = 0;
  const how = await waitForConnection(async () => ++polls === 3, { timeoutMs: 60_000, ...time });
  check('resolves as soon as the extension connects, without sleeping after', how === 'connected' && polls === 3 && time.clock() === 2000, `${how}, ${polls} polls, ${time.clock()} ms`);
}
{
  const time = fakeTime();
  let polls = 0;
  const how = await waitForConnection(async () => (polls++, false), { timeoutMs: 60_000, ...time });
  check('gives up at the deadline, polling once a second', how === 'timeout' && polls === 60, `${how}, ${polls} polls`);
}
{
  const how = await waitForConnection(async () => true, { timeoutMs: 0, ...fakeTime() });
  check('with no time to wait it does not poll', how === 'timeout');
}

// Setup run the way an agent or CI runs it, with no terminal and no --no-wait, ends at once.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tabhand-setup-wait-'));
try {
  const env = { ...process.env, HOME: home, USERPROFILE: home, TABHAND_NO_HARNESS_CLIS: '1', TABHAND_NO_OPEN: '1', TABHAND_HOME: '', TABHAND_DATA_DIR: '', XDG_CONFIG_HOME: '', CODEX_HOME: '', GEMINI_CLI_HOME: '' };
  const started = Date.now();
  const said = execFileSync(process.execPath, [path.join(root, 'bin', 'tabhand.mjs'), 'setup', '--yes', '--harness', 'claude'], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 });
  check('setup without a terminal does not wait for Chrome', !said.includes('Waiting for Chrome') && Date.now() - started < 60_000, `${Date.now() - started} ms`);
} catch (error) {
  check('setup without a terminal does not wait for Chrome', false, error.stderr?.toString() || error.message);
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}

const failed = results.filter((ok) => !ok).length;
console.log(failed ? `${failed} check(s) failed` : 'All checks passed');
process.exit(failed ? 1 : 0);
