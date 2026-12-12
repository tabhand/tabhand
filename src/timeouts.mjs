// Timings both sides of a call agree on: the host answers an agent's call after a while, and the
// agent stops waiting for one it may never hear about.

/**
 * How long one call may take before the agent hears that Chrome didn't answer. The host sends that
 * answer itself; the MCP server stops waiting a little after, in case the host never can (it was
 * frozen mid-write, say), so no call is ever left pending.
 */
export const REQUEST_TIMEOUT_MS = 120_000;
/** How much longer the agent waits than the host, so the host's own wording is the one it reads. */
export const AGENT_GRACE_MS = 10_000;
/**
 * How long a session whose agent went away keeps its tabs, so the agent can come back for them:
 * the same Claude Code conversation in a new process, or any later session, which sees them
 * marked as left open. Its tabs stay in Chrome either way; this is how long they stay available.
 */
export const RECONNECT_GRACE_MS = Number(process.env.TABHAND_RECONNECT_GRACE_MS) || 48 * 60 * 60_000;
