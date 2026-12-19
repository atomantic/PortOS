/** Offline SDK startup smoke using the real first-use installer in a disposable data root. */
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = await mkdtemp(join(tmpdir(), 'portos-bridge-sdk-smoke-'));
process.env.PORTOS_DATA_ROOT = root;
const dir = join(root, 'data/tools/message-bridges');
try {
  const [{ createTelegramBridge }, { createWhatsappAuth }, { loadBridgeSdk }] = await Promise.all([
    import('../server/services/messageBridges/telegram.js'),
    import('../server/services/messageBridges/whatsappAuth.js'),
    import('../server/services/messageBridges/bridgeSdk.js'),
  ]);
  await assert.rejects(readdir(dir), { code: 'ENOENT' });
  const telegram = await createTelegramBridge({ label: 'offline', apiId: 1, apiHash: '0123456789abcdef0123456789abcdef' });
  await telegram.destroy();
  assert.deepEqual((await readdir(dir)).map(entry => entry.split('-')[0]), ['telegram']);

  const [sdk, sameSdk] = await Promise.all([loadBridgeSdk('whatsapp'), loadBridgeSdk('whatsapp')]);
  assert.equal(sdk, sameSdk);
  const auth = createWhatsappAuth('offline-fixture', sdk, null);
  const socket = sdk.makeWASocket({
    auth: auth.state,
    logger: sdk.DEFAULT_CONNECTION_CONFIG.logger.child({}, { level: 'silent' }),
    autoConnect: false,
  });
  try {
    assert.equal(typeof socket.connect, 'function');
    assert.equal((await readdir(dir)).length, 2);
  } finally {
    await socket.end();
    await auth.close();
  }
  console.log('✅ Optional message SDKs installed separately and constructed without signing in.');
} finally {
  await rm(root, { force: true, recursive: true });
}
