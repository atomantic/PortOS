// Only the listener can mark a request remote. HTTP headers cannot grant local
// authority, even when a transport such as Tailcat connects through localhost.
//
// `remoteRequestHandler`, `markRemoteServer` (covers the Socket.IO handshake and upgrade a handler
// never sees) and `isRemoteRequest` preserve remote transport identity across a localhost hop without
// trusting client headers; the host-control gates refuse a marked request as non-local.
import { isLocalConnection, isOriginlessCrossSiteBrowserRequest } from '../../lib/portosAuthCore.js';

const remoteRequests = new WeakSet();

export function remoteRequestHandler(handler) {
  return (req, res) => {
    remoteRequests.add(req);
    return handler(req, res);
  };
}

// Socket.IO's `attach` intercepts its own handshake and upgrade requests before
// the server's request handler runs, so a handler-level mark never sees them.
// Prepending here (after `io.attach`) marks every request and upgrade the
// listener accepts; the engine.io socket keeps that handshake request as
// `socket.request`, which is what the socket auth gate checks.
export function markRemoteServer(server) {
  const mark = (req) => { remoteRequests.add(req); };
  server.prependListener('request', mark);
  server.prependListener('upgrade', mark);
  return server;
}

export const isRemoteRequest = (req) => remoteRequests.has(req);

// Host execution needs operator authority: a peer's credential — the scoped
// peer token or the legacy Basic password — never qualifies. Password-free
// installs require a local connection (see isLocalConnection). Neither req.ip
// nor the machine-local warning acknowledgement can grant authority.
export const hasHostControl = (auth, localConnection) =>
  (auth?.enabled === true && auth.authenticated === true && auth.method === 'session')
  || (auth?.enabled === false && auth.method !== 'peer' && auth.method !== 'basic' && localConnection === true);

// A request the Tailcat ingress accepted arrives from a loopback socket, so
// the address alone would read as local; the listener's remote mark wins.
const requestIsLocalConnection = (req) => !isRemoteRequest(req)
  && isLocalConnection(req.socket?.remoteAddress, req.headers);

export const hasManagedAppCredential = (req) => /^Bearer (?:mu1_|mv1_)/i.test(req.headers?.authorization ?? '');

// Server-derived HTTP authority; never read caller-provided body fields.
// A cross-site no-Origin browser request (an <img> load or navigation another
// page started) is never the operator, even over a loopback socket or a Lax cookie.
export const requestHasHostControl = (req) => !isOriginlessCrossSiteBrowserRequest(req)
  && !hasManagedAppCredential(req)
  && hasHostControl(req.portosAuthContext, requestIsLocalConnection(req));

// Labeled sessions belong to delegated principals, including local CoS agents.
export const requestHasOperatorHostControl = (req) => req.portosAuthContext?.sessionLabel == null
  && requestHasHostControl(req);
