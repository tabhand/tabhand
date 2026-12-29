// `tabhand update` in a throwaway home folder: with nothing installed it says so and creates
// nothing; on an install from an older version it replaces the helper without asking anything,
// without waiting for a browser and without touching the agents' configs; on the current
// version it says it's up to date. Never touches your real home folder.
//
//   node test/update.mjs

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERSION } from '../src/version.mjs';

if (process.platform === 'win32') {
  console.log('SKIP  macOS and Linux; the update goes through the same install as test/setup-windows.mjs');
  process.exit(0);
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tabhand-update-home-'));
const env = { ...process.env, HOME: home, TABHAND_NO_HARNESS_CLIS: '1', TABHAND_NO_OPEN: '1', TABHAND_HOME: '', TABHAND_DATA_DIR: '', XDG_CONFIG_HOME: '', CODEX_HOME: '', GEMINI_CLI_HOME: '' };
const bin = path.join(root, 'bin', 'tabhand.mjs');
const installed = path.join(home, '.tabhand');
const manifest = path.join(installed, 'extension', 'manifest.json');
const claudeConfig = path.join(home, '.claude.json');

/** Runs the CLI with a stdin that never closes, so anything that asks a question would hang. */
const run = (...args) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${args.join(' ')} still running after 30 s`));
    }, 30_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });

const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};

try {
  // Nothing installed yet.
  let result = await run('update');
  check('with nothing installed it says to run setup', /isn't installed yet\. Run `npx tabhand@latest setup`/.test(result.stdout), result.stdout);
  check('and exits 1, so a script knows nothing was updated', result.code === 1, `exit ${result.code}`);
  check('and creates nothing', fs.readdirSync(home).length === 0, fs.readdirSync(home).join(', '));

  // An install from an older version, in an agent that already has Tabhand.
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(claudeConfig, JSON.stringify({ numStartups: 3 }, null, 2));
  execFileSync(process.execPath, [bin, 'setup', '--yes', '--harness', 'claude', '--no-wait'], { env, stdio: 'ignore' });
  const old = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  fs.writeFileSync(manifest, JSON.stringify({ ...old, version: '0.18.0' }));
  fs.writeFileSync(path.join(installed, 'app', 'tabhand.mjs'), '// an old helper\n');
  const configBefore = fs.readFileSync(claudeConfig, 'utf8');

  result = await run('update');
  const lines = result.stdout.trim().split('\n');
  check('on an older install it reports from and to', lines[0] === `✓ Updated Tabhand helper from 0.18.0 to ${VERSION}`, lines[0]);
  check('and says to restart agent sessions', lines.at(-1) === 'Restart any open agent sessions to pick up the new version.', lines.at(-1));
  check('and exits 0 in a few lines, with no questions or banner', result.code === 0 && lines.length <= 3 && !/\[Y\/n\]|Tabhand 0\./.test(result.stdout), `exit ${result.code}, ${lines.length} lines`);
  check('the installed extension is now the current version', JSON.parse(fs.readFileSync(manifest, 'utf8')).version === VERSION);
  check('the installed helper is replaced', !fs.readFileSync(path.join(installed, 'app', 'tabhand.mjs'), 'utf8').startsWith('// an old helper'));
  check('the launcher is still there', fs.existsSync(path.join(installed, 'bin', 'tabhand')));
  check('the agent config is untouched', fs.readFileSync(claudeConfig, 'utf8') === configBefore);

  // Already current.
  result = await run('update');
  check('on the current version it says it is up to date', result.stdout.startsWith(`✓ Tabhand helper is up to date (${VERSION})`) && result.code === 0, result.stdout);
  check('and still leaves the agent config alone', fs.readFileSync(claudeConfig, 'utf8') === configBefore);

  // The old name for it.
  result = await run('upgrade');
  check('upgrade is the same command', result.stdout.startsWith('✓ Tabhand helper is up to date') && result.code === 0, result.stdout);

  // An install with no readable version.
  fs.rmSync(manifest);
  result = await run('update');
  check('with no readable version it names only the new one', result.stdout.startsWith(`✓ Updated Tabhand helper to ${VERSION}`), result.stdout);
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}

const failed = results.filter((ok) => !ok).length;
console.log(failed ? `${failed} check(s) failed` : 'All checks passed');
process.exit(failed ? 1 : 0);
