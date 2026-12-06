/** Read bounded regular rehearsal inputs and detect replacement or concurrent changes. */
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';

export const stableInput = (a, b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.ctimeNs === b.ctimeNs;
export const optionalStat = path => lstat(path, { bigint: true }).catch(error => {
  if (error.code === 'ENOENT') return null;
  throw error;
});

export async function copyInput(path, limit, optional) {
  const before = await optionalStat(path);
  if (!before && optional) return { path, before };
  if (!before?.isFile() || before.nlink !== 1n || before.size < 1n || before.size > limit) throw new Error('Invalid input');
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    if (!stableInput(before, await file.stat({ bigint: true }))) throw new Error('Input changed');
    const bytes = Buffer.alloc(Number(before.size));
    let pos = 0;
    while (pos < bytes.length) {
      const { bytesRead } = await file.read(bytes, pos, bytes.length - pos, pos);
      if (!bytesRead) throw new Error('Input shortened');
      pos += bytesRead;
    }
    if (!stableInput(before, await file.stat({ bigint: true }))) throw new Error('Input changed');
    return { path, before, bytes };
  } finally {
    await file.close();
  }
}
