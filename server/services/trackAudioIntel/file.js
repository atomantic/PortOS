/** Read and atomically replace derived track analysis in the dev/test file backend. */
import { join } from 'node:path';
import { PATHS, atomicWrite, readJSONFileStrict } from '../../lib/fileUtils.js';
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';

const queueWrite = createFileWriteQueue();
const filename = () => join(PATHS.data, 'track-audio-intel.json');

async function entries() {
  const { ok, value } = await readJSONFileStrict(filename(), []);
  if (!ok) throw new Error('Could not read track audio intelligence');
  return value;
}

export async function read(trackId, audioFilename) {
  return (await entries()).find(row => row.trackId === trackId && row.audioFilename === audioFilename) ?? null;
}

export const save = (record) => queueWrite(async () => {
  const rows = await entries();
  const index = rows.findIndex(row => row.trackId === record.trackId && row.audioFilename === record.audioFilename);
  if (index < 0) rows.push(record);
  else rows[index] = record;
  await atomicWrite(filename(), rows);
  return record;
});
