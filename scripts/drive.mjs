// Drives the Tabhand helper installed on this computer as an agent of its own, so a build that
// `tabhand setup` just installed can be tried on real sites without restarting the agent you are
// talking to (its own Tabhand tools stay on the build it started with).
//
//   node scripts/drive.mjs steps.json
//
// steps.json is a list of tool calls, run in order in one session:
//   [{ "tool": "browser_open_tab", "args": { "url": "https://github.com" }, "save": "t" },
//    { "tool": "browser_snapshot", "args": { "tabId": "$t", "find": "Issues" }, "ref": { "name": "issues", "re": "link \"Issues\"[^\\n]*\\[ref=(e\\d+)\\]" } },
//    { "tool": "browser_click", "args": { "tabId": "$t", "ref": "$issues" } },
//    { "tool": "browser_screenshot", "args": { "tabId": "$t" }, "shot": "/tmp/after.png" },
//    { "tool": "browser_close_tab", "args": { "tabId": "$t" } }]
// save: keep the tab id the result names, as $name. ref: keep the first capture of a regex over
// the result's text, as $name. shot: write a screenshot's image there. max: cut the printed text.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const file = process.argv[2];
if (!file) {
  console.error('Usage: node scripts/drive.mjs steps.json');
  process.exit(2);
}
const steps = JSON.parse(fs.readFileSync(file, 'utf8'));
const helper = path.join(os.homedir(), '.tabhand', 'bin', process.platform === 'win32' ? 'tabhand.cmd' : 'tabhand');
const client = new Client({ name: 'tabhand-drive', version: '1' });
await client.connect(new StdioClientTransport({ command: helper, args: ['mcp', '--label', 'Claude', '--theme', 'claude'] }));

const saved = {};
const fill = (value) => {
  if (typeof value === 'string' && value.startsWith('$')) return saved[value.slice(1)];
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, fill(inner)]));
  return value;
};

let failed = 0;
for (const step of steps) {
  try {
    const result = await client.callTool({ name: step.tool, arguments: fill(step.args ?? {}) }, undefined, { timeout: 120_000 });
    if (result.isError) failed++;
    const text = (result.content ?? []).filter((item) => item.type === 'text').map((item) => item.text).join('\n');
    console.log(`## ${step.tool}${result.isError ? ' (error)' : ''}\n${step.max ? text.slice(0, step.max) : text}\n`);
    const image = (result.content ?? []).find((item) => item.type === 'image');
    if (image && step.shot) {
      fs.writeFileSync(step.shot, Buffer.from(image.data, 'base64'));
      console.log(`## screenshot saved to ${step.shot}\n`);
    }
    if (step.save) saved[step.save] = Number(/Tab (\d+)/.exec(text)?.[1]);
    if (step.ref) {
      saved[step.ref.name] = new RegExp(step.ref.re).exec(text)?.[1];
      console.log(`## $${step.ref.name} = ${saved[step.ref.name]}\n`);
    }
  } catch (error) {
    failed++;
    console.log(`## ${step.tool} threw: ${error.message}\n`);
  }
}
await client.close();
process.exit(failed ? 1 : 0);
