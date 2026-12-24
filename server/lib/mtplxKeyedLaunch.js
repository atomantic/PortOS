/** How PortOS launches `mtplx serve` with a key that never reaches argv or a log. */

import { promisify } from 'node:util';
import { execFile } from './childProcess.js';
import { newLocalServerKey } from './localServerKeyToken.js';
import { clearLocalServerKey, localServerKeyPath, publishLocalServerKey } from './localServerKeys.js';

// MTPLX prints a sign-in URL holding the key to stdout, where its startup errors also go, so the stream is
// kept and the key removed before PM2 writes it. The second form is the key MTPLX makes if the file is gone.
const REDACT = 's/portos-local-[0-9a-f]\\{48\\}/[REDACTED]/g;s/mtplx-[0-9a-f]\\{48\\}/[REDACTED]/g';
// `exec` keeps PM2's process the server itself; `sed -l` (macOS, the only MTPLX platform) flushes by line.
const REDACTING_EXEC = `exec "$0" "$@" > >(exec /usr/bin/sed -l '${REDACT}') 2> >(exec /usr/bin/sed -l '${REDACT}' >&2)`;

async function unsupportedReason(binaryPath) {
  // A key the operator put in the environment already protects the server and their clients hold it.
  if (process.env.MTPLX_API_KEY || process.env.MTPLX_AUTH) return 'an MTPLX key is already set in the environment';
  const help = await promisify(execFile)(binaryPath, ['serve', '--help'], { timeout: 30_000 })
    .then(({ stdout, stderr }) => `${stdout}${stderr}`)
    .catch(() => null);
  if (help === null) return 'its `serve --help` could not be read';
  return help.includes('--api-key-file') ? null : 'this MTPLX has no --api-key-file';
}

/**
 * The PM2 script and args for `mtplx <args>` on `port`, publishing the key the server will read.
 * Falls back to the plain launch, with no key, when the server cannot take one.
 */
export async function keyedMtplxLaunch({ binaryPath, args, port }) {
  const reason = await unsupportedReason(binaryPath);
  if (reason) {
    await clearLocalServerKey('mtplx');
    console.log(`ℹ️ MTPLX starting without a PortOS key: ${reason}`);
    return { binaryPath, args };
  }
  await publishLocalServerKey('mtplx', newLocalServerKey(), `127.0.0.1:${port}`);
  return {
    binaryPath: '/bin/bash',
    args: ['-c', REDACTING_EXEC, binaryPath, ...args, '--api-key-file', localServerKeyPath('mtplx')],
  };
}
