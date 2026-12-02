import { useCallback, useEffect, useRef, useState } from 'react';
import useMounted from '../../hooks/useMounted';
import { startRealtimeCall } from '../../services/voiceRealtime';

const MAX_CAPTIONS = 8;

export default function useRealtimeCallSession() {
  const [call, setCall] = useState({ phase: 'idle', error: '' });
  const [captions, setCaptions] = useState([]);
  const mounted = useMounted();
  const handle = useRef(null);
  // Invalidate pending mic/worklet startup and ignore callbacks from a stopped call.
  const attempt = useRef(0);

  const stopCall = useCallback((error = '') => {
    attempt.current += 1;
    const current = handle.current;
    handle.current = null;
    current?.stop();
    if (mounted.current) setCall({ phase: 'idle', error });
  }, [mounted]);
  useEffect(() => () => stopCall(), [stopCall]);

  const start = async () => {
    setCaptions([]);
    setCall({ phase: 'loading', error: '' });
    const mine = ++attempt.current;

    const caption = (kind, text, sourceCards) => {
      if (attempt.current !== mine || !text) return;
      setCaptions((prev) => [...prev, { id: `${Date.now()}-${Math.random()}`, kind, text, sourceCards }].slice(-MAX_CAPTIONS));
    };

    try {
      const started = await startRealtimeCall({
        onState: (state) => {
          if (attempt.current !== mine) return;
          if (state?.error) stopCall(state.error);
          else if (state?.loading) setCall({ phase: 'loading', error: '' });
          else if (state?.active) setCall({ phase: 'live', error: '' });
          else if (state?.reason === 'sidecar-closed') stopCall('The realtime voice stopped.');
          // The handset End action reports a local stop without a reason.
          else if (state?.active === false && !state.reason) stopCall();
        },
        onReply: ({ text, cancelled }) => caption('assistant', cancelled ? `${text} (interrupted)` : text),
        onDelegate: ({ task }) => caption('task', task),
        onResult: ({ text, sourceCards }) => caption('result', text, sourceCards),
      });
      if (attempt.current === mine) handle.current = started;
      else started.stop();
    } catch (err) {
      if (attempt.current === mine) stopCall(err.message);
    }
  };

  const interrupt = () => handle.current?.interrupt();
  const hangUp = () => stopCall();

  return { call, captions, start, interrupt, hangUp };
}
