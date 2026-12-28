import { useCallback, useEffect, useMemo, useState } from 'react';

export function usePlaylistLibrary({ fetchPlaylists, canLoad = true, initialLoading = false, getItems, matchesItem }) {
  const [snapshot, setSnapshot] = useState(null);
  const [loading, setLoading] = useState(initialLoading);
  const [error, setError] = useState(null);
  const [query, setQuery] = useState('');

  const loadPlaylists = useCallback(() => {
    setLoading(true);
    return fetchPlaylists({ silent: true })
      .then((result) => {
        setSnapshot(result?.snapshot || null);
        setError(null);
      })
      .catch((err) => setError(err || new Error('Request failed')))
      .finally(() => setLoading(false));
  }, [fetchPlaylists]);

  const reset = useCallback(() => { setSnapshot(null); setError(null); }, []);

  useEffect(() => { if (canLoad) loadPlaylists(); }, [canLoad, loadPlaylists]);

  const storedPlaylists = canLoad && Array.isArray(snapshot?.playlists) ? snapshot.playlists : [];
  const filteredPlaylists = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return storedPlaylists;
    return storedPlaylists.filter((playlist) => String(playlist.name || '').toLowerCase().includes(needle)
      || getItems(playlist).some((item) => matchesItem(item, needle)));
  }, [query, storedPlaylists, getItems, matchesItem]);
  const itemCount = storedPlaylists.reduce((total, playlist) => total + getItems(playlist).length, 0);

  return { snapshot, storedPlaylists, filteredPlaylists, itemCount, loading, error, query, setQuery, loadPlaylists, reset, canLoad };
}
