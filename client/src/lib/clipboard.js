/**
 * `copyToClipboard`, `writeClipboardSilently`, `readClipboard` — safe across insecure-origin contexts.
 *
 * Use these instead of `navigator.clipboard.writeText` inline.
 */

import toast from '../components/ui/Toast';

export { readClipboard, writeClipboardSilently } from './clipboardCore.js';

const clipboard = () => globalThis.navigator?.clipboard;

// Pass `successMessage: null` to keep the failure/insecure-context toasts but
// suppress the success toast — for callers that own a transient "Copied"
// indicator in their own UI.
export async function copyToClipboard(text, successMessage = 'Copied') {
  if (!text) return false;
  const c = clipboard();
  if (!c?.writeText) {
    // `navigator.clipboard` can be missing on insecure origins *or* on secure
    // origins where the API is disabled (unsupported browser, Permissions
    // Policy, etc.). Only call out the insecure-context case when we can
    // confirm it — otherwise stay generic so the message isn't misleading.
    const insecure = globalThis.isSecureContext === false;
    toast.error(insecure ? 'Clipboard unavailable on insecure context' : 'Clipboard unavailable');
    return false;
  }
  try {
    await c.writeText(text);
    if (successMessage) toast.success(successMessage);
    return true;
  } catch {
    toast.error('Copy failed');
    return false;
  }
}
