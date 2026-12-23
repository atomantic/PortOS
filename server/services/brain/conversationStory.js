/**
 * Opens a story from an imported ChatGPT conversation in the Writers Room.
 *
 * The draft holds the chosen messages exactly as archived, in conversation order, with an
 * empty line between two messages. The text always comes from the archive, never from the
 * memory's `content`, which is a shortened preview. A Brain thread links the memory and the
 * work; opening the conversation again returns that work. No model call.
 */

import { ServerError } from '../../lib/errorHandler.js';
import { createKeyedFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { canonicalThreadRefKind } from '../../lib/threadRefKinds.js';
import { readArchivedConversation } from '../chatgptImport.js';
import { createWork } from '../writersRoom/local.js';
import { getWork } from '../writersRoom/workManifest.js';
import * as brainStorage from './brainStorage.js';
import { linkThroughThread, sameRef } from './threadLinks.js';

const TITLE_MAX = 300;
const LABEL_MAX = 200;
// One at a time per conversation, so a double click cannot create two works.
const queueOpen = createKeyedFileWriteQueue();

const isWork = (ref) => canonicalThreadRefKind(ref?.kind) === 'work';
const refsOf = (thread) => (Array.isArray(thread.refs) ? thread.refs : []);
const result = (work, created) => ({
  work: { id: work.id, title: work.title },
  openPath: `/writers-room/works/${encodeURIComponent(work.id)}`,
  created,
});

// A finished thread still records the link. A deleted work does not count.
async function findExistingWork(memoryRef) {
  const threads = (await brainStorage.getThreadListRows()).filter((thread) => refsOf(thread).some((ref) => sameRef(ref, memoryRef)));
  for (const ref of threads.flatMap(refsOf).filter(isWork)) {
    const work = await getWork(ref.id).catch((err) => {
      if (err.status === 404 || err.status === 400) return null;
      throw err;
    });
    if (work) return work;
  }
  return null;
}

async function readStory(memory, messageIds) {
  const archive = await readArchivedConversation(memory.sourceRef);
  if (!Array.isArray(archive?.messages)) {
    throw new ServerError('The full conversation is not on this machine. Import the ChatGPT export here, or open it on the machine that imported it.', { status: 409, code: 'CONVERSATION_NOT_HERE' });
  }
  const chosen = new Set(messageIds);
  const messages = archive.messages.filter((message) => chosen.has(message.id));
  if (messages.length !== chosen.size) {
    throw new ServerError('This conversation was imported again since you opened it. Reload it and choose the messages again.', { status: 409, code: 'CONVERSATION_CHANGED' });
  }
  return messages.map((message) => message.text).join('\n\n');
}

export function openConversationStory(memoryId, { messageIds, another = false }) {
  return queueOpen(memoryId, async () => {
    const memory = await brainStorage.getById('memories', memoryId);
    if (!memory) throw new ServerError('Memory entry not found', { status: 404, code: 'NOT_FOUND' });
    if (memory.source !== 'chatgpt-import' || !memory.sourceRef) {
      throw new ServerError('Only an imported conversation can be opened as a story.', { status: 400, code: 'NOT_A_CONVERSATION' });
    }
    const memoryTitle = String(memory.title ?? '').trim();
    const memoryRef = { kind: 'brain.memory', id: memory.id, label: memoryTitle.slice(0, LABEL_MAX) || memory.id };
    const existing = another ? null : await findExistingWork(memoryRef);
    if (existing) return result(existing, false);

    const body = await readStory(memory, messageIds);
    const title = memoryTitle.replace(/^story:\s*/i, '').slice(0, TITLE_MAX) || 'Untitled story';
    const work = await createWork({ title, kind: 'short-story', body });
    await linkThroughThread({
      sourceRef: memoryRef,
      targetRef: { kind: 'work', id: work.id, label: work.title.slice(0, LABEL_MAX) },
      title: title.slice(0, LABEL_MAX),
      nextAction: 'Continue the story',
      // On a thread about several conversations the work would look like the story of each of them.
      canJoin: (refs) => refs.every((ref) => ref.kind !== 'brain.memory' || ref.id === memory.id),
    });
    console.log(`📖 Opened conversation ${memory.id} as work ${work.id} (${messageIds.length} messages, ${body.length} chars)`);
    return result(work, true);
  });
}
