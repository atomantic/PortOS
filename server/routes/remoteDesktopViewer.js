import { viewerQuerySchema } from '../lib/remoteDesktopViewerValidation.js';
import express from '../lib/http/index.js';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { asyncHandler, failValidation, ServerError } from '../lib/errorHandler.js';
import { remoteDesktopBroker } from '../services/remoteDesktop.js';
import { loadOptionalNpmRuntime } from '../services/optionalRuntimes/npmRuntime.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const viewerTemplate = readFileSync(join(__dirname, '..', 'views', 'remote-desktop.html'), 'utf8');
const router = express.Router();
const vendor = express.Router();
let revision;

// Asset URLs cannot provision dependencies. Only a valid viewer session can load them first.
router.use('/vendor', vendor);

router.get('/', asyncHandler(async (req, res) => {
  const parsed = viewerQuerySchema.safeParse(req.query);
  if (!parsed.success) failValidation(parsed);
  const { token } = parsed.data;
  const expired = () => res.status(401).type('text/plain').send('This remote desktop link is invalid or expired. Return to PortDeck and start a new session.');
  if (!remoteDesktopBroker.hasSession(token)) return expired();
  if (!revision) {
    const { vendorRoot, vendorRevision } = await loadOptionalNpmRuntime('remote-desktop');
    if (!remoteDesktopBroker.hasSession(token)) return expired();
    if (!/^[a-f0-9]{64}$/.test(vendorRevision)) {
      throw new ServerError('Remote Desktop viewer runtime has an invalid revision.', { status: 503 });
    }
    if (!revision) {
      revision = vendorRevision;
      vendor.use(`/${revision}`, express.static(vendorRoot, { index: false, immutable: true, maxAge: '1y' }));
    }
  }
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
  res.type('html').send(viewerTemplate.replaceAll('__REMOTE_DESKTOP_TOKEN__', token)
    .replaceAll('__REMOTE_DESKTOP_VENDOR_REVISION__', revision));
}));

export default router;
