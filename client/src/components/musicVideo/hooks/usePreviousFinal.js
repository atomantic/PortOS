import { useEffect, useState } from 'react';
import { getMusicVideoPreviousFinal } from '../../../services/apiMusicVideo.js';
import { subscribeSocketEvent } from '../../../hooks/useSocketEvent';

// The kept previous final (`{ id, createdAt }`) or null; `undefined` until read. Reads again when the
// project's final changes (a new render or a switch) and when cleanup removes or keeps renders.
export default function usePreviousFinal(projectId, renderHistoryId) {
  const [previous, setPrevious] = useState(undefined);
  useEffect(() => {
    if (!projectId || !renderHistoryId) { setPrevious(null); return undefined; }
    let live = true;
    let ticket = 0;
    const read = () => {
      const mine = ++ticket;
      getMusicVideoPreviousFinal(projectId, { silent: true })
        .then(reply => { if (live && mine === ticket) setPrevious(reply?.previous ?? null); })
        .catch(() => { if (live && mine === ticket) setPrevious(null); });
    };
    read();
    const stop = subscribeSocketEvent('music-video:render-cleanup', event => { if (event.projectId === projectId) read(); });
    return () => { live = false; stop(); };
  }, [projectId, renderHistoryId]);
  return previous ?? null;
}
