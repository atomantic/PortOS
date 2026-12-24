/** Reads one conversation archive off the server's event loop: parsing a large one takes longer than a search may block. */

import { readFile } from 'node:fs/promises';
import { parentPort } from 'node:worker_threads';
import { safeJSONParse } from '../../lib/jsonIo.js';
import { conversationChunks, findMatch } from '../../lib/brain/conversationTextIndex.js';

const OPS = {
  index: (archive) => ({ title: String(archive.title ?? '').replaceAll('\u0000', ''), chunks: conversationChunks(archive) }),
  locate: (archive, terms) => findMatch(archive.messages, terms),
};

parentPort.on('message', async ({ id, op, path, terms }) => {
  try {
    const archive = safeJSONParse(await readFile(path, 'utf8'), null, { allowArray: false });
    parentPort.postMessage(archive ? { id, result: OPS[op](archive, terms) } : { id, unreadable: true });
  } catch (err) {
    parentPort.postMessage({ id, error: { code: err.code, message: err.message } });
  }
});
