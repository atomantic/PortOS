/** Atomically stores configured Stitch loops, their bounded audit history, and the last attempted Start. */
/* Storage: file-primary, machine-local — data/private/stitch-browser.json. The
 * active browser sign-in and opt-in are local to this install, never federated.
 * An uncertain Start remains on the owning loop until Stitch confirms it. */
import { join } from 'node:path';
import { atomicWrite } from '../../lib/fileCore.js';
import { PATHS } from '../../lib/paths.js';
import { readJSONFileStrict, unreadableStoreError } from '../../lib/jsonIo.js';
import { createMutex } from '../../lib/asyncMutex.js';
import { stitchBrowserStoreSchema } from '../../lib/stitchBrowserValidation.js';

export const createStitchBrowserStore = (path = join(PATHS.data, 'private', 'stitch-browser.json')) => {
  const withLock = createMutex();
  async function read() {
    const result = await readJSONFileStrict(path, { version: 1, entries: [] }, { allowArray: false });
    const parsed = result.ok && stitchBrowserStoreSchema.safeParse(result.value);
    if (!parsed?.success) throw unreadableStoreError(path);
    return parsed.data;
  }
  const update = fn => withLock(async () => {
    const current = await read();
    const next = stitchBrowserStoreSchema.parse(fn(current));
    await atomicWrite(path, next, { mode: 0o600 });
    return next;
  });
  return { read, update };
};
