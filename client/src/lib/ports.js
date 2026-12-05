// Share the frozen port map with the server. server/lib/ports.test.js pins it
// against ecosystem.config.cjs, the source of truth documented in docs/PORTS.md.
export {
  PORTS,
  DEFAULT_PEER_PORT,
  DEFAULT_TAILCAT_LOCAL_PORT,
  DEFAULT_TAILCAT_REMOTE_PORT,
} from '../../../lib/ports.js';
