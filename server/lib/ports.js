// Re-exports shared port constants and PostgreSQL port selection for server callers.
export {
  DEFAULT_PEER_PORT,
  DEFAULT_TAILCAT_LOCAL_PORT,
  DEFAULT_TAILCAT_REMOTE_PORT,
  PORTS,
  resolvePostgresPort,
} from '../../lib/ports.js';
