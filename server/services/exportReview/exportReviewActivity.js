// A review's media reads and retirement must not overlap. Saved review notes
// are durable; only in-flight access to its exact rendered bytes holds them.
import { ServerError } from '../../lib/errorHandler.js';

const readers = new Map();
const retiring = new Set();
export const isExportReviewActive = id => readers.has(id);
const busy = () => new ServerError('An export review or media retirement is in progress. Try again.', { status: 409, code: 'CONFLICT' });

export async function withExportReviewMedia(id, action) {
  if (retiring.has(id)) throw busy();
  readers.set(id, (readers.get(id) || 0) + 1);
  try { return await action(); }
  finally {
    const left = readers.get(id) - 1;
    if (left) readers.set(id, left);
    else readers.delete(id);
  }
}

export async function withExportReviewRetirement(id, action) {
  if (readers.has(id) || retiring.has(id)) throw busy();
  retiring.add(id);
  try { return await action(); }
  finally { retiring.delete(id); }
}
