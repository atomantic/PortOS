// The one write path for private integration credentials (#21638).
//
// `PUT /api/settings/credentials/:id` and the remaining integration endpoint
// (`PUT /telegram/config`) all
// store through `saveCredential`, so a credential obeys the same rules wherever it is
// entered. Per-credential rules live in `CREDENTIAL_HOOKS`: `validate(value)` runs
// before the write, `afterSave(value)` after it. Values are write-only: never log or
// return them.
import { ServerError } from '../lib/errorHandler.js';
import { HF_TOKEN_REGEX } from '../lib/hfTokenFormat.js';
import { isValidTelegramBotToken } from '../lib/telegramTokenFormat.js';
import { PRIVATE_CREDENTIALS, putCredential } from './privateKeyStore.js';
import { getSettings, updateSettingsWith } from './settings.js';

const HF_TOKEN_MAX = 200;
const CIVITAI_KEY_MAX = 256;

const invalid = (message) => new ServerError(message, { status: 400, code: 'VALIDATION_ERROR' });

const CREDENTIAL_HOOKS = Object.freeze({
  // '' clears, so only a non-empty value must look like a Hub token.
  huggingface: Object.freeze({
    validate: (value) => {
      if (value !== '' && (value.length > HF_TOKEN_MAX || !HF_TOKEN_REGEX.test(value))) {
        throw invalid('Token must look like `hf_…`');
      }
    },
  }),
  civitai: Object.freeze({
    validate: (value) => {
      if (value.length > CIVITAI_KEY_MAX) throw invalid(`API key must be at most ${CIVITAI_KEY_MAX} characters`);
    },
  }),
  'slack-apps': Object.freeze({
    validate: async (value) => {
      if (!value) return;
      const { parseSlackApps } = await import('../lib/messagesValidation.js');
      if (!parseSlackApps(value).length) {
        throw invalid('Enter a JSON array of Slack profiles with unique names and client IDs, and a client secret for each app.');
      }
    },
  }),
  telegram: Object.freeze({
    // The MCP bridge owns the bot token while selected; a second poller would fight it.
    validate: async (value) => {
      const settings = await getSettings();
      if (settings.telegram?.method === 'mcp-bridge') {
        throw new ServerError('Manual Telegram configuration is unavailable while the MCP bridge is active', {
          status: 409,
          code: 'TELEGRAM_METHOD_MISMATCH',
        });
      }
      // '' clears; anything else must be a BotFather token before it is stored.
      if (value !== '' && !isValidTelegramBotToken(value)) {
        throw invalid('Enter the bot token from BotFather, for example 123456789:ABC...');
      }
    },
    // init() tears the running bot down first and starts none when no token is stored,
    // so one call covers both a new token and a cleared one. No test message.
    afterSave: async () => {
      const telegram = await import('./telegram.js');
      await telegram.init(false);
    },
  }),
});

/**
 * Validate and store one private credential. `value` is already trimmed by the
 * caller's schema; '' clears. `afterSave: false` lets a caller that follows up with
 * its own side effect (`PUT /telegram/config` also stores the chat id) skip the hook.
 */
export async function saveCredential(id, value, { afterSave = true } = {}) {
  const entry = PRIVATE_CREDENTIALS.find((item) => item.id === id);
  if (!entry) throw new ServerError('Unknown credential', { status: 404, code: 'NOT_FOUND' });
  const hooks = CREDENTIAL_HOOKS[id];
  await hooks?.validate?.(value);
  await updateSettingsWith((current) => {
    putCredential(current, entry, value);
    return current;
  });
  if (afterSave) await hooks?.afterSave?.(value);
}
