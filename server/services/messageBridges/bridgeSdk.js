// Preserve message-specific runtime errors for pairing and reconnect callers.
import { ServerError } from '../../lib/http/serverError.js';
import { loadOptionalNpmRuntime } from '../optionalRuntimes/npmRuntime.js';

export { validateOptionalRuntimeLock as validateBridgeSdkLock } from '../optionalRuntimes/npmRuntime.js';

export async function loadBridgeSdk(type) {
  if (type !== 'telegram' && type !== 'whatsapp') throw new Error('Unknown message bridge SDK.');
  try {
    return await loadOptionalNpmRuntime(type);
  } catch {
    const label = type === 'telegram' ? 'Telegram' : 'WhatsApp';
    throw new ServerError(
      `Could not prepare the ${label} SDK. Check npm and access to registry.npmjs.org, then retry. The saved login was not changed.`,
      { status: 503, code: 'MESSAGE_BRIDGE_SDK_UNAVAILABLE' },
    );
  }
}
