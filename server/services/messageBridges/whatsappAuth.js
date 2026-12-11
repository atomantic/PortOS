// Adapts Baileys' mutable credentials and Signal key batches to one encrypted, serialized account snapshot.
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { writeBridgeSession } from './sessions.js';

export function createWhatsappAuth(accountId, { BufferJSON, initAuthCreds, proto }, session) {
  const saved = session == null ? { creds: initAuthCreds(), keys: {} } : JSON.parse(session, BufferJSON.reviver);
  if (!saved?.creds?.noiseKey || !saved.keys || typeof saved.keys !== 'object') throw new Error('Invalid WhatsApp session');
  const keys = new Map(Object.entries(saved.keys).map(([type, values]) => [type, new Map(Object.entries(values))]));
  const queue = createFileWriteQueue();
  let persistent = session != null;
  let closed = false;

  const save = () => persistent && !closed ? queue(() => writeBridgeSession(accountId, {
    type: 'whatsapp',
    session: JSON.stringify({ creds: saved.creds, keys: Object.fromEntries([...keys].map(([type, map]) => [type, Object.fromEntries(map)])) }, BufferJSON.replacer),
  })) : Promise.resolve();

  return {
    state: {
      creds: saved.creds,
      keys: {
        async get(type, ids) {
          const result = Object.create(null);
          for (const id of ids) {
            const value = keys.get(type)?.get(id);
            if (value != null) result[id] = type === 'app-state-sync-key' ? proto.Message.AppStateSyncKeyData.fromObject(value) : value;
          }
          return result;
        },
        async set(batch) {
          for (const [type, values] of Object.entries(batch)) {
            const map = keys.get(type) ?? new Map();
            keys.set(type, map);
            for (const [id, value] of Object.entries(values)) {
              if (value == null) map.delete(id);
              else map.set(id, value);
            }
          }
          await save();
        },
      },
    },
    update(creds) {
      Object.assign(saved.creds, creds);
      return save();
    },
    persist() {
      persistent = true;
      return save();
    },
    close() {
      closed = true;
      return queue.idle();
    },
  };
}
