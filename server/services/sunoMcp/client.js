/** Only the typed library and generation tools of Suno's official MCP are reachable from PortOS. */
import { ServerError } from '../../lib/errorHandler.js';
import { openStreamableMcp } from '../../lib/streamableMcp.js';

export const SUNO_AUTH_SERVER = 'https://studio-api-prod.suno.com/api/v2/external/oauth';
export const SUNO_RESOURCE = 'https://api.suno.com/mcp';
// Deliberately omit "download". Listening takes place on Suno; PortOS never retrieves file bytes.
export const SUNO_SCOPE = 'api:v0 credits:spend library:read library:search library:write offline_access';
export const SUNO_TOOLS = Object.freeze({
  create: 'audio-create', cover: 'audio-covers-create', extend: 'audio-extensions-create',
  list: 'library-list', search: 'library-search', song: 'audio-retrieve',
});
const allowedTools = new Set(Object.values(SUNO_TOOLS));

export const sunoError = (message, code = 'SUNO_MCP_ERROR', status = 502) => new ServerError(message, { status, code });

export function openSunoMcp(token) {
  return openStreamableMcp({
    resource: SUNO_RESOURCE, token, allowedTools, error: sunoError,
    label: 'Suno MCP', reconnectCode: 'SUNO_MCP_RECONNECT',
  });
}
