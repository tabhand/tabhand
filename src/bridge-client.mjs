// Connection from an agent session (the MCP server) to the native host's Unix socket.

import fs from 'node:fs';
import net from 'node:net';
import { socketPath, tokenPath } from './paths.mjs';
import { AGENT_GRACE_MS, REQUEST_TIMEOUT_MS } from './timeouts.mjs';

export const NOT_CONNECTED =
  'Tabhand cannot reach Chrome. Ask the user to open Chrome and check that the Tabhand extension is installed and enabled (`tabhand status` shows the setup).';

/** What an agent reads when a call outlives the bridge's own answer (see the timeouts module). */
export const NO_ANSWER = 'Chrome did not answer in time.';

export const OLD_BRIDGE =
  "Tabhand's helper in Chrome is from before it knew about Chrome profiles. Ask the user to quit Chrome and open it again, which restarts it.";

export class BridgeClient {
  /**
   * conversation, or else parent and cwd: who the agent is (its conversation, or the process that
   * runs it and its folder). If the app restarts this MCP server, the new one gets the old session's
   * tabs back by them.
   * @param {{sessionId: string, label: string, theme?: string, look?: {name?: string, color?: string}, conversation?: string, parent?: number, cwd?: string}} options
   */
  constructor({ sessionId, label, theme = 'agent', look, conversation, parent, cwd }) {
    this.sessionId = sessionId;
    this.label = label;
    this.theme = theme;
    this.look = look;
    this.conversation = conversation;
    this.parent = parent;
    this.cwd = cwd;
    /** @type {net.Socket | null} */
    this.socket = null;
    /** @type {Promise<void> | null} */
    this.connecting = null;
    this.pending = new Map();
    this.nextId = 1;
    /** The Chrome profile the agent chose, if it did: told to the bridge each time this connects. */
    this.profile = null;
    this.knowsProfiles = false;
    /** The version of the Tabhand extension the bridge talks to, from its welcome. */
    this.extensionVersion = null;
  }

  connect() {
    if (this.socket && !this.socket.destroyed) return Promise.resolve();
    if (this.connecting) return this.connecting;
    this.connecting = new Promise((resolve, reject) => {
      let token;
      try {
        token = fs.readFileSync(tokenPath(), 'utf8').trim();
      } catch {
        reject(new Error(NOT_CONNECTED));
        return;
      }
      const socket = net.connect(socketPath());
      let buffer = '';
      let welcomed = false;
      // A socket the kernel accepts for a bridge that never answers its hello would hold the call
      // for good; bound it like a call, so the agent hears that Chrome isn't reachable.
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(NOT_CONNECTED));
      }, REQUEST_TIMEOUT_MS);
      socket.setEncoding('utf8');
      socket.once('connect', () => {
        const hello = { type: 'hello', token, sessionId: this.sessionId, label: this.label, theme: this.theme, look: this.look, profile: this.profile ?? undefined, conversation: this.conversation, parent: this.parent, cwd: this.cwd };
        socket.write(JSON.stringify(hello) + '\n');
      });
      socket.on('data', (data) => {
        buffer += data;
        let index;
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          let message;
          try {
            message = JSON.parse(line);
          } catch {
            continue;
          }
          if (message.type === 'welcome') {
            welcomed = true;
            clearTimeout(timer);
            // Bridges from 0.9 on can tell Chrome profiles apart.
            this.knowsProfiles = message.profiles === true;
            // The extension's own version: newer than this code means the npm side wasn't updated.
            this.extensionVersion = typeof message.extension === 'string' && message.extension ? message.extension : null;
            // A restarted MCP server may have taken over its earlier session's tabs.
            if (typeof message.sessionId === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(message.sessionId)) this.sessionId = message.sessionId;
            this.socket = socket;
            resolve();
          } else if (message.type === 'error') {
            reject(new Error(`Tabhand refused the connection: ${message.error}`));
          } else if (message.type === 'response') {
            const entry = this.pending.get(message.id);
            if (!entry) continue;
            this.pending.delete(message.id);
            if (message.ok) entry.resolve(message.result);
            else entry.reject(new Error(message.error || 'Unknown error'));
          }
        }
      });
      socket.on('error', () => {});
      socket.on('close', () => {
        clearTimeout(timer);
        if (!welcomed) reject(new Error(NOT_CONNECTED));
        // Requests on a socket this client has already moved on from belong to the newer one.
        if (this.socket !== socket) return;
        this.socket = null;
        for (const entry of this.pending.values()) entry.reject(new Error('Lost the connection to Chrome. Try again.'));
        this.pending.clear();
      });
    }).finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  /** Sends one command to the extension and resolves with its result. */
  async request(cmd, params = {}) {
    // The host answers a call that Chrome leaves pending; this bounds the call if it can't.
    const deadline = Date.now() + REQUEST_TIMEOUT_MS + AGENT_GRACE_MS;
    await this.connect();
    // The agent chose a profile, but this bridge can't tell profiles apart (an older helper took over):
    // new work would land in whichever profile it runs in, possibly signed in as someone else.
    if (this.profile && !this.knowsProfiles && !Number.isInteger(params.tabId) && !Number.isInteger(params.forTab)) throw new Error(OLD_BRIDGE);
    const id = this.nextId++;
    const left = deadline - Date.now();
    if (left <= 0) throw new Error(NO_ANSWER);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(NO_ANSWER));
      }, left);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.socket.write(JSON.stringify({ type: 'request', id, cmd, params }) + '\n');
    });
  }

  close() {
    this.socket?.destroy();
  }
}
