/**
 * Drive a feature's PortOS-installed runtime toward its toggle: on installs it, off removes it.
 *
 * The latest toggle wins: a job that settles while the state it worked toward is no longer
 * wanted starts the opposite job. One job runs at a time (the runner's own slot).
 *
 * `needed(goal)` says whether a job is due for that goal (false: already there, or blocked).
 * `launch({ io, goal, onSettled })` starts the job and must call `onSettled` when it ends.
 */
export function createFeatureRuntimeDriver({ label, jobs, needed, launch }) {
  // The latest explicit toggle. `null` until one arrives in this process.
  let desired = null;

  const start = (io, goal) => launch({
    io,
    goal,
    onSettled: async () => {
      if (desired !== null && desired !== goal) await drive(io);
    },
  });

  async function drive(io) {
    const goal = desired;
    try {
      if (!await needed(goal)) return null;
      return start(io, goal);
    } catch (error) {
      // A busy job settles later and re-drives from its onSettled.
      console.log(`⏭️ ${label} ${goal ? 'install' : 'removal'} not started: ${error.message}`);
      return null;
    }
  }

  return {
    /** Feature toggle hook. Never throws: the toggle already saved, and the card shows the state. */
    async reconcile({ io, enabled }) {
      desired = enabled === true;
      if (jobs.status().job) return null;
      return drive(io);
    },
    /** An explicit Install/Retry press: accepted only while the feature is on (the route checks). */
    install({ io }) {
      desired = true;
      return start(io, true);
    },
    /** After an unrelated job on the same runner: drive to the latest toggle, if one arrived. */
    resume({ io }) {
      return desired === null ? null : drive(io);
    },
    /** Test-only: forget the toggle. */
    reset() {
      desired = null;
    },
  };
}
