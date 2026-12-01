import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite } from '../../server/lib/fileUtils.js';

export const OWNED_OUTPUT_PATHS = ['notifications.json'];

// The document has already passed JSON.parse. Slice the array at its outer
// commas so surviving records keep their original bytes, even in a restored
// file with different spacing or escape sequences.
function dropEntries(raw, superseded) {
  let depth = 0;
  let notifications = false;
  let start = 0;
  let end = 0;
  let entries = [];
  for (const { 0: token, index } of raw.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}[\],]/g)) {
    if (token.startsWith('"')) {
      if (depth === 1 && JSON.parse(token) === 'notifications' && /^\s*:\s*\[/.test(raw.slice(index + token.length))) {
        notifications = true;
        entries = [];
      }
      continue;
    }
    if (token === '{' || token === '[') {
      depth += 1;
      if (notifications && depth === 2) start = end = index + 1;
    } else if (token === '}' || token === ']') {
      if (notifications && depth === 2) {
        entries.push(raw.slice(end, index));
        end = index;
        notifications = false;
      }
      depth -= 1;
    } else if (notifications && depth === 2) {
      entries.push(raw.slice(end, index));
      end = index + 1;
    }
  }
  return raw.slice(0, start) + entries.filter((_, index) => !superseded.has(index)).join(',') + raw.slice(end);
}

export default {
  async up({ rootDir }) {
    const path = join(rootDir, 'data', 'notifications.json');
    const raw = await readFile(path, 'utf8').catch((err) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    if (raw === null) return;
    const data = JSON.parse(raw);
    const newest = new Map();
    const superseded = new Set();
    for (const [index, note] of data.notifications.entries()) {
      const projectId = note?.metadata?.projectId;
      if (note?.type !== 'music_video_attention' || !projectId) continue;
      const parsedTime = Date.parse(note.timestamp);
      const time = Number.isFinite(parsedTime) ? parsedTime : -Infinity;
      const previous = newest.get(projectId);
      if (previous && previous.time > time) {
        superseded.add(index);
        continue;
      }
      if (previous) superseded.add(previous.index);
      newest.set(projectId, { index, time });
    }
    if (superseded.size === 0) return;
    await atomicWrite(path, dropEntries(raw, superseded));
  },
};
