import { useCallback, useEffect, useRef, useState } from 'react';
import useCoalescedRead from '../../../hooks/useCoalescedRead';
import { useSocketEvent } from '../../../hooks/useSocketEvent';
import { listDawProjects, listDawSessions } from '../../../services/apiDaw.js';

export const dawSessionPath = (id) => `/music/daw/${encodeURIComponent(id)}`;

export function useDawSessionList({ includeLibrary = false } = {}) {
  const [state, setState] = useState({ status: 'loading', sessions: [], library: [], error: '' });
  const [attempt, setAttempt] = useState(0);
  const readCurrent = useRef(null);
  // A queued refresh must use the current effect, even if the previous read has just settled.
  const read = useCallback(() => readCurrent.current?.(), []);
  const refresh = useCoalescedRead(read);

  useEffect(() => {
    let active = true;
    setState((prev) => ({ ...prev, status: 'loading', error: '' }));
    readCurrent.current = async () => {
      try {
        const { sessions, library } = includeLibrary
          ? await listDawProjects({ silent: true })
          : { sessions: await listDawSessions({ silent: true }), library: [] };
        if (active) setState({ status: 'ready', sessions, library, error: '' });
      } catch (err) {
        if (active) setState((prev) => prev.status === 'ready' ? prev : {
          status: 'error', sessions: [], library: [], error: err?.message || 'Could not load DAW sessions',
        });
      }
    };
    refresh();
    return () => {
      active = false;
      readCurrent.current = null;
    };
  }, [attempt, includeLibrary, refresh]);

  useSocketEvent('daw:changed', refresh, { reconcile: refresh });
  useSocketEvent('track:changed', refresh, { enabled: includeLibrary });

  return { ...state, reload: () => setAttempt((n) => n + 1), dropSession: (id) => setState((prev) => ({ ...prev, sessions: prev.sessions.filter((session) => session.id !== id) })) };
}
