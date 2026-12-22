import { constantEqual, hashToken, isBrowserRequest, isLoopbackHostname } from '../../lib/portosAuthCore.js';
import { readCosRunnerAuthToken } from '../lib/cos/cosRunnerAuth.js';

const WILDCARD_HOSTS = new Set(['0.0.0.0', '::', '*']);

// Parse an authority, not a URL: userinfo, paths and malformed ports must not
// turn an attacker-controlled Host into an allowed hostname.
const hostname = (value) => {
  if (typeof value !== 'string') return null;
  if (value === '::1' || value === '::') return value;
  const match = /^(?:\[([a-f\d:]+)\]|([a-z\d.-]+))(?::\d{1,5})?$/i.exec(value);
  return match ? (match[1] || match[2]).toLowerCase() : null;
};

const extractBearerToken = (req) => {
  const authHeader = req?.headers?.authorization;
  // RFC 6750: the Bearer scheme name is case-insensitive.
  if (typeof authHeader !== 'string' || authHeader.length <= 7) return null;
  if (authHeader.slice(0, 7).toLowerCase() !== 'bearer ') return null;
  const token = authHeader.slice(7).trim();
  return token.length > 0 ? token : null;
};

const hasValidBearerToken = (req, expectedToken) => {
  if (typeof expectedToken !== 'string' || expectedToken.length === 0) return false;
  const provided = extractBearerToken(req);
  if (!provided) return false;
  return constantEqual(hashToken(provided), hashToken(expectedToken));
};

export const runnerRequestRefusal = (req, { host = process.env.HOST, authToken } = {}) => {
  if (isBrowserRequest(req)) return 'BROWSER_REQUEST_REJECTED';
  const requestedHost = hostname(req?.headers?.host);
  const configuredHost = hostname(host);
  if (!requestedHost || !(isLoopbackHostname(requestedHost)
    || (configuredHost && !WILDCARD_HOSTS.has(configuredHost) && requestedHost === configuredHost))) {
    return 'HOST_NOT_ALLOWED';
  }
  const expectedToken = authToken === undefined ? readCosRunnerAuthToken() : authToken;
  if (!hasValidBearerToken(req, expectedToken)) return 'UNAUTHORIZED';
  return null;
};

// Express and Engine.IO share this boundary; browser pages, DNS rebinding
// names, and unauthenticated local clients must all fail closed.
export const createRunnerRequestGuard = (options = {}) => (req, res, next) => {
  const code = runnerRequestRefusal(req, options);
  if (!code) return next();
  const status = code === 'UNAUTHORIZED' ? 401 : 403;
  const error = code === 'UNAUTHORIZED'
    ? 'Runner authentication required'
    : 'Runner accepts only trusted native clients';
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error, code }));
};

export const runnerRequestGuard = createRunnerRequestGuard();
