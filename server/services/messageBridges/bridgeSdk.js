// Preserve message-specific runtime errors for pairing and reconnect callers.
import { ServerError } from '../../lib/http/serverError.js';
import { loadOptionalNpmRuntime, OPTIONAL_RUNTIME_ADVICE } from '../optionalRuntimes/npmRuntime.js';

export { validateOptionalRuntimeLock as validateBridgeSdkLock } from '../optionalRuntimes/npmRuntime.js';

export async function loadBridgeSdk(type) {
  if (type !== 'telegram' && type !== 'whatsapp') throw new Error('Unknown message bridge SDK.');
  try {
    return await loadOptionalNpmRuntime(type);
  } catch (error) {
    const label = type === 'telegram' ? 'Telegram' : 'WhatsApp';
    throw new ServerError(
      `Could not prepare the ${label} SDK. ${OPTIONAL_RUNTIME_ADVICE[error.context?.cause] ?? OPTIONAL_RUNTIME_ADVICE['npm-failed']} The saved login was not changed.`,
      { status: 503, code: 'MESSAGE_BRIDGE_SDK_UNAVAILABLE', context: { cause: error.context?.cause } },
    );
  }
}
