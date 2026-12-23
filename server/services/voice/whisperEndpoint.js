/** The URL PortOS calls a configured speech-to-text endpoint at, with the managed server's private prefix added. */

import { readLocalServerKey } from '../../lib/localServerKeys.js';
import { PORTS } from '../../lib/ports.js';

export const WHISPER_APP = 'portos-whisper';

const argAfter = (args, flag) => (Array.isArray(args) ? args[args.indexOf(flag) + 1] : undefined);

/**
 * `endpoint` unchanged unless PM2 is running PortOS's whisper-server on that host and port with the prefix
 * in PortOS's state file. A user-started or external server never sees the prefix.
 */
export async function whisperBaseUrl(endpoint) {
  const key = readLocalServerKey('whisper');
  if (!key || !URL.canParse(endpoint)) return endpoint;
  const { hostname, port } = new URL(endpoint);
  // Loaded on demand: only an install with a managed server needs PM2 in the speech path.
  const { getAppStatus } = await import('../pm2.js');
  const app = await getAppStatus(WHISPER_APP);
  const managed = app?.status === 'online' && argAfter(app.args, '--request-path') === `/${key}`
    && argAfter(app.args, '--host') === hostname && argAfter(app.args, '--port') === (port || String(PORTS.WHISPER));
  return managed ? `${endpoint.replace(/\/+$/, '')}/${key}` : endpoint;
}
