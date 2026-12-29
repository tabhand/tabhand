// Versions compare as numbers, part by part: 0.9.0 is older than 0.15.0, though it sorts first as
// text. The extension, the MCP server and `tabhand status` all read them the same way.

/** A version's major, minor and patch as numbers; anything missing counts as 0. */
const parts = (version) => {
  const given = String(version ?? '')
    .trim()
    .split('.', 3)
    .map((part) => Number.parseInt(part, 10) || 0);
  return [given[0] ?? 0, given[1] ?? 0, given[2] ?? 0];
};

/** -1 when a is older than b, 1 when it is newer, 0 when they are the same. */
export function compareVersions(a, b) {
  const [left, right] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  return 0;
}

/**
 * Whether the helper on this computer is older than the extension. One that connected without
 * saying its version is from before it said, so it is older too; null means none has connected.
 */
export function helperOutdated(helperVersion, extensionVersion) {
  if (helperVersion === null || helperVersion === undefined) return false;
  return helperVersion === '' || compareVersions(helperVersion, extensionVersion) < 0;
}

/** What an agent is told, once per session, when the helper on this computer is older. */
export const oldHelperNote = (extensionVersion) =>
  `The Tabhand helper on this computer is older than the extension (${extensionVersion}). Ask the user to run npx tabhand@latest update in a terminal, then restart this agent.`;
