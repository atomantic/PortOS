/** Browser clipboard primitives that do not depend on UI components. */
const clipboard = () => globalThis.navigator?.clipboard;

export async function writeClipboardSilently(text) {
  const c = clipboard();
  if (!text || !c?.writeText) return false;
  try {
    await c.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export async function readClipboard() {
  const c = clipboard();
  if (!c?.readText) return null;
  try {
    return await c.readText();
  } catch {
    return null;
  }
}
