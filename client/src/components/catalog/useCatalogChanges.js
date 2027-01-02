import useCancelableDebounce from '../../hooks/useCancelableDebounce';
import { useSocketEvent } from '../../hooks/useSocketEvent';

/** Calls `onChange` once after a burst of catalog item changes, and after a reconnect. */
export default function useCatalogChanges(onChange) {
  const [schedule] = useCancelableDebounce();
  const changed = () => schedule(onChange, 300);
  useSocketEvent('catalog:primitive-changed', changed, { reconcile: changed });
}
