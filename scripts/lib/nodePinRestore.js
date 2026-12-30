/**
 * Undo a Node.js update's runtime switch from `scripts/update.mjs`, once PortOS is stopped and the server that
 * pinned the new Node can no longer roll it back.
 *
 * ZERO external dependencies: it runs while `node_modules` may be half installed.
 */

import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { parseEnvFile, upsertEnvKey } from './envFile.js';

const PIN_KEY = 'PORTOS_NODE_INTERPRETER';

/**
 * @param {string} handoff - JSON from `pinAndRestart`: `pinned` (the new Node), `saved` and `exported` (the pin
 *   `.env` and the server's environment held before, null when absent) and `launchAgent` (`{file, contents}`
 *   as it was before the rewrite, null when it was not rewritten)
 * @param {{ root: string, env?: object, log: (message: string) => void }} options - `env` is what pm2 starts the apps with
 */
export function restorePreviousNodePin(handoff, { root, env = process.env, log }) {
  const attempt = (what, action) => {
    try { action(); } catch (error) { log(`⚠️  Could not restore ${what}: ${error.message}`); }
  };
  attempt('the previous Node runtime', () => {
    const { pinned, saved, exported, launchAgent } = JSON.parse(handoff);
    const envPath = join(root, '.env');
    // A later update may have pinned another Node since; its pin and boot script stay.
    if (!pinned || parseEnvFile(envPath)[PIN_KEY] !== pinned) return;
    log('↩️  The install did not finish, so PortOS goes back to the previous Node.js.');
    // An exported pin beats `.env`, so the apps get the previous one even if the write below fails.
    const previous = exported ?? saved;
    if (previous) env[PIN_KEY] = previous;
    else delete env[PIN_KEY];
    // The new Node is first on this process's PATH, where an unpinned `node` would still find it.
    const path = (env.PATH || '').split(delimiter).filter(dir => dir !== dirname(pinned));
    env.PATH = [...(previous ? [dirname(previous)] : []), ...path].join(delimiter);
    attempt('the previous Node pin', () => upsertEnvKey(envPath, PIN_KEY, saved ?? ''));
    if (launchAgent) {
      attempt('the pm2 LaunchAgent', () => {
        // launchd loads only `*.plist`, so a half-written temporary file is never read.
        const temporary = `${launchAgent.file}.portos-tmp`;
        readFileSync(launchAgent.file); // never create an agent that was removed meanwhile
        writeFileSync(temporary, launchAgent.contents);
        renameSync(temporary, launchAgent.file);
      });
    }
  });
}
