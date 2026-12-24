/**
 * Restart processes of this PortOS through PM2, after the response that announces it has left.
 */
import * as pm2Service from './pm2.js';

const RESPONSE_DELAY_MS = 500;

/**
 * Whether PM2 runs this process, so a restart brings it back. PM2 runs every script through its own
 * container file. Its environment variables prove nothing, because each child process inherits them.
 */
export const canRestartItself = () => /ProcessContainerFork(Bun)?\.js$/.test(process.argv[1] ?? '');

/** Restart `processNames` in order, shortly after this call. `onFailure` gets each process PM2 could not restart. */
export function restartPortosSoon(processNames, { pm2Home, onFailure } = {}) {
  setTimeout(async () => {
    console.log(`🔄 Self-restart: restarting ${processNames.join(', ')}`);
    for (const name of processNames) {
      await pm2Service.restartApp(name, pm2Home).catch(err => {
        console.error(`❌ Self-restart failed for ${name}: ${err.message}`);
        onFailure?.(err);
      });
    }
  }, RESPONSE_DELAY_MS);
}
