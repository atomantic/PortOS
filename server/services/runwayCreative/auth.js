/** Dynamic registration + PKCE for the fixed Runway Creative authorization server. */
import { createMcpOAuthClient } from '../../lib/mcpOAuthClient.js';
import { RUNWAY_CREATIVE_ORIGIN, RUNWAY_CREATIVE_RESOURCE, RUNWAY_CREATIVE_SCOPE, creativeError } from './client.js';

const auth = createMcpOAuthClient({
  fileName: 'runway-creative.oauth.enc',
  callbackPath: '/media/runway',
  authServer: RUNWAY_CREATIVE_ORIGIN,
  resource: RUNWAY_CREATIVE_RESOURCE,
  scope: RUNWAY_CREATIVE_SCOPE,
  error: creativeError,
  label: 'Runway',
  reconnectMessage: 'Connect your Runway Creative workspace again.',
  reconnectCode: 'RUNWAY_CREATIVE_RECONNECT',
  expiredStateMessage: 'This Runway sign-in expired. Start again from Media Gen.',
  expiredStateCode: 'RUNWAY_CREATIVE_STATE',
});

export const {
  start: startRunwayCreativeAuth,
  complete: completeRunwayCreativeAuth,
  status: runwayCreativeStatus,
  getAccessToken: getRunwayCreativeAccessToken,
  disconnect: disconnectRunwayCreativeAuth,
} = auth;
