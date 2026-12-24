/** The URL PortOS calls a configured speech-to-text endpoint at, with the managed server's private prefix added. */

import { readLocalServerAddress, readLocalServerKey } from '../../lib/localServerKeys.js';
import { PORTS } from '../../lib/ports.js';

export const WHISPER_APP = 'portos-whisper';

const argAfter = (args, flag) => (Array.isArray(args) ? args[args.indexOf(flag) + 1] : undefined);

/**
 * `endpoint` unchanged unless PM2 is running PortOS's whisper-server on that host and port with the prefix
 * in PortOS's state file. A user-started or external server never sees the prefix. When PM2 cannot be read,
 * the address recorded at launch decides.
 */
export async function whisperBaseUrl(endpoint) {
  const key = readLocalServerKey('whisper');
  if (!key || !URL.canParse(endpoint)) return endpoint;
  const { hostname, port } = new URL(endpoint);
  // Loaded on demand: only an install with a managed server needs PM2 in the speech path.
  const { getAppStatusStrict } = await import('../pm2.js');
  const app = await getAppStatusStrict(WHISPER_APP);
  const address = `${hostname}:${port || PORTS.WHISPER}`;
  const managed = app === null
    ? ['127.0.0.1', 'localhost'].includes(hostname) && readLocalServerAddress('whisper') === address
    : app.status === 'online' && argAfter(app.args, '--request-path') === `/${key}`
      && `${argAfter(app.args, '--host')}:${argAfter(app.args, '--port')}` === address;
  return managed ? `${endpoint.replace(/\/+$/, '')}/${key}` : endpoint;
}
