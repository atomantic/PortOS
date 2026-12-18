import { useEffect, useState } from 'react';
import { listDawProjects, listDawSessions } from '../../../services/apiDaw.js';

export const dawSessionPath = (id) => `/music/daw/${encodeURIComponent(id)}`;

export function useDawSessionList({ includeLibrary = false } = {}) {
  const [state, setState] = useState({ status: 'loading', sessions: [], library: [], error: '' });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setState((prev) => ({ ...prev, status: 'loading', error: '' }));
    const request = includeLibrary ? listDawProjects({ silent: true })
      : listDawSessions({ silent: true }).then((sessions) => ({ sessions, library: [] }));
    request
      .then(({ sessions, library }) => live && setState({ status: 'ready', sessions, library, error: '' }))
      .catch((err) => live && setState({ status: 'error', sessions: [], library: [], error: err?.message || 'Could not load DAW sessions' }));
    return () => { live = false; };
  }, [attempt, includeLibrary]);
  return { ...state, reload: () => setAttempt((n) => n + 1), dropSession: (id) => setState((prev) => ({ ...prev, sessions: prev.sessions.filter((session) => session.id !== id) })) };
}

