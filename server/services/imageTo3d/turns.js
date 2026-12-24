/**
 * First-in, first-out turns for this process's 3D builds.
 *
 * A build takes its place
 * when it is started and holds the front until it leaves, so builds run one at a
 * time in start order. Leaving from anywhere in the line lets the rest move up.
 */

const line = [];

export function takeTurn() {
  let grant;
  const granted = new Promise((resolve) => { grant = resolve; });
  const turn = { grant };
  line.push(turn);
  if (line.length === 1) grant();
  return {
    isFirst: () => line[0] === turn,
    /** Resolves at the front of the line, or once `signal` aborts. */
    async wait(signal) {
      if (signal.aborted) return;
      let onAbort;
      const aborted = new Promise((resolve) => { onAbort = resolve; signal.addEventListener('abort', onAbort); });
      await Promise.race([granted, aborted]);
      signal.removeEventListener('abort', onAbort);
    },
    leave() {
      const index = line.indexOf(turn);
      if (index < 0) return;
      line.splice(index, 1);
      if (index === 0) line[0]?.grant();
    },
  };
}
