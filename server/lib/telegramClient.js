/**
 * Telegram Bot Client
 * fetch-based polling loop replacing node-telegram-bot-api
 */

import { EventEmitter } from 'node:events';
import { readResponseJson } from './readResponseJson.js';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { sleep } from './fileCore.js';
import { isValidTelegramBotToken } from './telegramTokenFormat.js';

const BASE_URL = 'https://api.telegram.org/bot';
const POLL_TIMEOUT_SEC = 30;
const API_TIMEOUT_MS = 10_000; // regular calls: sendMessage, getMe, etc.
const UPLOAD_TIMEOUT_MS = 120_000; // multipart media uploads up to the 50 MB Bot API ceiling
const POLL_CLIENT_TIMEOUT_MS = (POLL_TIMEOUT_SEC + 15) * 1000; // client-side deadline for long-poll requests
const RETRY_DELAY_API_ERROR_MS = 5_000;
const RETRY_DELAY_NETWORK_ERROR_MS = 2_000;

// The token is a URL path segment: reject anything outside BotFather's shape before
// it can alter the request path. The message never echoes the token.
function buildUrl(token, method) {
  if (!isValidTelegramBotToken(token)) throw new Error('Telegram bot token is malformed');
  return `${BASE_URL}${token}/${method}`;
}

function unwrapResult(json, method) {
  if (!json.ok) {
    const err = new Error(json.description || `Telegram API error: ${method}`);
    if (json.error_code !== undefined) err.error_code = json.error_code;
    throw err;
  }
  return json.result;
}

async function apiCall(token, method, body = {}) {
  // Telegram JSON API expects reply_markup as an object, not a pre-serialized string
  const payload = { ...body };
  if (typeof payload.reply_markup === 'string') {
    payload.reply_markup = JSON.parse(payload.reply_markup);
  }

  const res = await fetch(buildUrl(token, method), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    redirect: 'error',
    signal: AbortSignal.timeout(API_TIMEOUT_MS)
  });
  return unwrapResult(await readResponseJson(res), method);
}

/** The bytes to send, without the place a picture or video was taken. Rejects when a file cannot be checked. */
async function readAttachment(path) {
  // Lazy: FFmpeg stays out of the server boot closure.
  const { sharedMediaKind, withoutLocation } = await import('./sharing/withoutLocation.js');
  const kind = sharedMediaKind(path);
  if (!kind) return readFile(path);
  const { createSharedCopyDir, removeSharedCopyDir } = await import('./sharing/sharedCopies.js');
  const dir = await createSharedCopyDir();
  try {
    return await readFile(await withoutLocation(path, join(dir, basename(path)), { kind }));
  } finally {
    await removeSharedCopyDir(dir);
  }
}

/**
 * Upload one file through a multipart Bot API media method using Node's
 * built-in FormData/Blob. `attachment` is a `resolveDeliverable` result from
 * `lib/telegramDeliverables.js` — callers must never pass an unvalidated path.
 * Throws like `apiCall` on an API error.
 *
 * @param {string} token
 * @param {string|number} chatId
 * @param {{ path: string, filename: string, method: string, field: string, caption?: string|null }} attachment
 */
export async function uploadMedia(token, chatId, attachment) {
  const url = buildUrl(token, attachment.method); // validate before any file is read
  const bytes = await readAttachment(attachment.path);
  const form = new FormData();
  form.append('chat_id', String(chatId));
  // Plain-text caption: it comes from a filename or producer text, so no
  // parse_mode — an unescaped `<` would otherwise make Telegram reject the upload.
  if (attachment.caption) form.append('caption', attachment.caption);
  form.append(attachment.field, new Blob([bytes]), attachment.filename);

  const res = await fetch(url, {
    method: 'POST',
    body: form,
    redirect: 'error',
    signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS)
  });
  return unwrapResult(await readResponseJson(res), attachment.method);
}

/**
 * Create a Telegram bot client.
 * @param {string} token - Bot token from BotFather
 * @param {{ polling?: boolean }} opts
 */
export function createTelegramBot(token, opts = {}) {
  const emitter = new EventEmitter();
  const textHandlers = []; // { regex, fn }
  let offset = 0;
  let polling = false;
  let activePollController = null;

  // EventEmitter/onText handlers may be async and reject. The emitter does not
  // await listeners, so a rejected promise would surface as an unhandled
  // rejection (process-killing on Node ≥15). Route every handler invocation
  // through this wrapper so a throwing handler logs instead of crashing.
  function runHandler(label, fn, args) {
    Promise.resolve()
      .then(() => fn(...args))
      .catch(err => console.error(`❌ Telegram ${label} handler error: ${err?.message || String(err)}`));
  }

  async function pollLoop() {
    while (polling) {
      activePollController = new AbortController();
      let updates;
      try {
        const res = await fetch(buildUrl(token, 'getUpdates'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ offset, timeout: POLL_TIMEOUT_SEC, allowed_updates: ['message'] }),
          redirect: 'error',
          signal: AbortSignal.any([activePollController.signal, AbortSignal.timeout(POLL_CLIENT_TIMEOUT_MS)])
        });
        const json = await readResponseJson(res);
        if (!json.ok) {
          // Retry after a delay on API errors
          await sleep(RETRY_DELAY_API_ERROR_MS);
          continue;
        }
        updates = json.result;
      } catch (err) {
        // Aborted (stopPolling called) or network/parse error
        if (!polling) break;
        if (err?.name !== 'AbortError') {
          console.warn(`⚠️ Telegram poll error, retrying: ${err?.message || String(err)}`);
        }
        await sleep(RETRY_DELAY_NETWORK_ERROR_MS);
        continue;
      }

      for (const update of updates) {
        offset = update.update_id + 1;
        if (update.message) {
          const msg = update.message;
          if (msg.text) {
            for (const { regex, fn } of textHandlers) {
              const match = msg.text.match(regex);
              if (match) runHandler(`onText(${regex})`, fn, [msg, match]);
            }
          }
          emitter.emit('message', msg);
        }
      }
    }
  }

  function startPolling() {
    if (!polling) return;
    pollLoop().catch(err => {
      console.error(`❌ Telegram poll loop fatal: ${err?.message || String(err)}`);
      if (polling) setTimeout(startPolling, 5000);
    });
  }

  if (opts.polling) {
    polling = true;
    startPolling();
  }

  return {
    getMe() {
      return apiCall(token, 'getMe');
    },
    sendMessage(chatId, text, extra = {}) {
      return apiCall(token, 'sendMessage', { chat_id: chatId, text, ...extra });
    },
    sendMedia(chatId, attachment) {
      return uploadMedia(token, chatId, attachment);
    },
    onText(regex, fn) {
      textHandlers.push({ regex, fn });
    },
    on(event, fn) {
      // Wrap so an async listener that rejects can't leak an unhandled rejection.
      emitter.on(event, (...args) => runHandler(event, fn, args));
    },
    async stopPolling() {
      polling = false;
      activePollController?.abort();
      activePollController = null;
    }
  };
}
