/** Dynamic registration + PKCE for the fixed Suno MCP authorization server. */
import { createMcpOAuthClient } from '../../lib/mcpOAuthClient.js';
import { SUNO_AUTH_SERVER, SUNO_RESOURCE, SUNO_SCOPE, sunoError } from './client.js';

const auth = createMcpOAuthClient({
  fileName: 'suno-mcp.oauth.enc',
  callbackPath: '/music/generate/render?engine=suno',
  authServer: SUNO_AUTH_SERVER,
  registerPath: '/register/',
  authorizePath: '/authorize/',
  tokenPath: '/token/',
  resource: SUNO_RESOURCE,
  scope: SUNO_SCOPE,
  scopeOnRegister: true,
  scopeOnRefresh: true,
  error: sunoError,
  label: 'Suno',
  reconnectMessage: 'Connect your Suno account again.',
  reconnectCode: 'SUNO_MCP_RECONNECT',
  expiredStateMessage: 'This Suno sign-in expired. Start again from Music.',
  expiredStateCode: 'SUNO_MCP_STATE',
});

export const {
  start: startSunoAuth,
  complete: completeSunoAuth,
  status: sunoStatus,
  getAccessToken: getSunoAccessToken,
  disconnect: disconnectSunoAuth,
} = auth;
