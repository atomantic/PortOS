import { useSocketResource } from '../../../hooks/useSocketResource.js';
import { getSourceWatches } from '../../../services/apiSourceWatches.js';

const EVENTS = ['brain:watches:changed'];

export default function useSourceWatches(type) {
  const { data, loading, error, refetch, updateData } = useSocketResource(
    async ({ signal }) => Object.fromEntries(
      (await getSourceWatches(type, { signal, silent: true })).map(watch => [watch.sourceId, watch]),
    ),
    { events: EVENTS, matchesEvent: payload => payload?.sourceType === type },
  );
  return {
    watches: data ?? {},
    loading,
    loaded: data !== null,
    error,
    refetch,
    apply(id, watch) {
      updateData(previous => ({ ...previous, [id]: watch }));
    },
  };
}
