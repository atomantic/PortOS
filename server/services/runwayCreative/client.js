/** The Creative MCP uses the user's Creative workspace, never the Dev API. */
import { ServerError } from '../../lib/errorHandler.js';
import { openStreamableMcp } from '../../lib/streamableMcp.js';
import { withRunwayReason } from './failureReason.js';

export const RUNWAY_CREATIVE_ORIGIN = 'https://mcp.runwayml.com';
export const RUNWAY_CREATIVE_RESOURCE = `${RUNWAY_CREATIVE_ORIGIN}/mcp`;
export const RUNWAY_CREATIVE_SCOPE = 'api:read_write';

export const CREATIVE_ESTIMATE_TOOLS = Object.freeze(['estimate_credits', 'estimate_credit', 'estimate_cost', 'estimate_generate_video']);

/** Each audio tool is an explicit choice, with no fallback between tools. */
export const CREATIVE_AUDIO_TOOLS = Object.freeze({ speech: 'generate_speech', effects: 'generate_sound_effect', music: 'generate_music' });

const TOOLS = new Set(['whoami', 'list_models', 'get_model', 'generate_image', 'generate_video', ...Object.values(CREATIVE_AUDIO_TOOLS), 'get_task', 'init_upload', 'complete_upload', ...CREATIVE_ESTIMATE_TOOLS]);

export const creativeError = (message, code = 'RUNWAY_CREATIVE_ERROR', status = 502) => new ServerError(message, { status, code });

export function openCreativeMcp(token, { signal } = {}) {
  return openStreamableMcp({
    resource: RUNWAY_CREATIVE_RESOURCE, token, allowedTools: TOOLS, error: creativeError,
    label: 'Runway Creative MCP', reconnectCode: 'RUNWAY_CREATIVE_RECONNECT', signal, explain: withRunwayReason,
  });
}
