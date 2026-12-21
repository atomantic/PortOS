/** Refine clip drawer (#25120): loads one take's refinement options, then hands them to the editor's form. */
import { useEffect, useState } from 'react';
import Drawer from '../Drawer.jsx';

// `loadKey` names the take; a new key discards the previous take's answer.
export default function ClipRefinementDrawer({ loadKey, load, onClose, children }) {
  const [state, setState] = useState({ data: null, error: null });
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    load().then(
      (data) => { if (active) setState({ data, error: null }); },
      (err) => { if (active) setState({ data: null, error: err.message || 'Could not load this clip.' }); },
    );
    return () => { active = false; };
    // `load` is rebuilt each render; `loadKey` names what it reads.
  }, [loadKey, retry]);
  const retryLoad = () => { setState({ data: null, error: null }); setRetry((value) => value + 1); };
  return (
    <Drawer open onClose={onClose} closeLabel="Close clip refinement" title="Refine clip" size="lg">
      {state.data ? children(state.data)
        : state.error ? (
          <div className="space-y-2">
            <p role="alert" className="text-port-error">{state.error}</p>
            <button type="button" className="port-btn port-btn-secondary" onClick={retryLoad}>Retry</button>
          </div>
        ) : <p role="status" className="text-port-text-muted">Loading clip and video edit models…</p>}
    </Drawer>
  );
}
