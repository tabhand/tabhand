// The one-line review nudge at the bottom of the toolbar panel. It counts the steps agents have
// finished in this profile, in chrome.storage.local and nowhere else (nothing is sent anywhere),
// and shows once the count reaches NUDGE_AFTER_RUNS, until the user dismisses it.

export const RUNS_KEY = 'completedRuns';
export const DISMISSED_KEY = 'reviewNudgeDismissed';
export const NUDGE_AFTER_RUNS = 5;

/** Commands the extension answers for Tabhand's own sake, not for an agent's work: they never count. */
const HOUSEKEEPING = new Set(['diagnostics', 'timing', 'baseline_timing', 'simulate_detach', 'list_tabs', 'reload_extension', 'upload_part']);

/** Whether a finished command is an agent's step. */
export const countsAsRun = (cmd) => !HOUSEKEEPING.has(cmd);

/** Whether the nudge shows, given what storage holds. */
export const nudgeDue = ({ [RUNS_KEY]: runs = 0, [DISMISSED_KEY]: dismissed = false } = {}) => !dismissed && Number(runs) >= NUDGE_AFTER_RUNS;

/**
 * Counts finished steps. The count lives in memory and storage keeps it across worker restarts; it
 * stops at the threshold, since nothing reads it beyond that, so a busy agent doesn't write storage
 * on every step.
 */
export function runCounter(area) {
  let count = area
    .get(RUNS_KEY)
    .then((stored) => Number(stored[RUNS_KEY]) || 0)
    .catch(() => 0);
  return {
    /** Counts one finished command, if it was an agent's step. Resolves with the count after it. */
    note(cmd) {
      if (!countsAsRun(cmd)) return count;
      count = count.then(async (runs) => {
        if (runs >= NUDGE_AFTER_RUNS) return runs;
        try {
          await area.set({ [RUNS_KEY]: runs + 1 });
          return runs + 1;
        } catch {
          return runs;
        }
      });
      return count;
    },
  };
}
