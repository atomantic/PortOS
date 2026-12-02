import { useSocketResource } from '../../hooks/useSocketResource';
import { getFleetPeerHosts } from '../../services/apiProviders';

const PEER_EVENTS = ['instances:peers:updated'];
const readPeerHosts = ({ signal }) => getFleetPeerHosts({ silent: true, signal });

export default function useFleetPeerHosts(enabled) {
  return useSocketResource(readPeerHosts, { namespace: 'instances', events: PEER_EVENTS, enabled });
}
