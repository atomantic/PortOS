/**
 * Read `gh` output that is not JSON (a diff, a job log) with any `gh` version, escape bytes included.
 *
 * Since 2.97.0 `gh` refuses to hand captured text that holds a raw escape byte to its caller, and
 * names `--allow-escape-sequences` in the refusal. Older versions fail on that flag, so it is sent
 * only after `gh` asked for it. JSON needs none of this: `gh` writes the byte there as a visible `^[`.
 *
 * The text is untrusted and comes back unchanged, because the hidden-content rules
 * (`modelAbuseGuard.js`) must see the escape byte to report it. Never write it to a log or terminal.
 */

/** Whether `gh` withheld its output because of an escape byte. The same call always ends the same way. */
export const isGhEscapeRefusal = (message) => /terminal escape sequences/i.test(String(message ?? ''));

/** `run(args)` resolves with the text, or rejects with an error whose message holds what `gh` wrote to stderr. */
export async function readGhText(run, args) {
  try {
    return await run(args);
  } catch (error) {
    if (!isGhEscapeRefusal(error.message)) throw error;
    return run([...args, '--allow-escape-sequences']);
  }
}

/** The unified diff of one pull request. */
export const readPullRequestDiff = (run, number, repoSpec) => readGhText(run, ['pr', 'diff', String(number), '--repo', repoSpec]);
