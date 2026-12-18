import { useEffect, useState } from 'react';
import { listDawSessions } from '../../../services/apiDaw.js';

export const dawSessionPath = (id) => `/music/daw/${encodeURIComponent(id)}`;

export function useDawSessionList() {
  const [state, setState] = useState({ status: 'loading', sessions: [], error: '' });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setState((prev) => ({ ...prev, status: 'loading', error: '' }));
    listDawSessions({ silent: true })
      .then((sessions) => live && setState({ status: 'ready', sessions, error: '' }))
      .catch((err) => live && setState({ status: 'error', sessions: [], error: err?.message || 'Could not load DAW sessions' }));
    return () => { live = false; };
  }, [attempt]);
  return { ...state, reload: () => setAttempt((n) => n + 1), dropSession: (id) => setState((prev) => ({ ...prev, sessions: prev.sessions.filter((session) => session.id !== id) })) };
}

