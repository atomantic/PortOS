/**
 * OpenCodeInDaw — the Code studio's handoff: a new DAW session holding the
 * editor's PortOS Synth code as its first lane, at the code's own tempo.
 * The session is created only when the button is pressed.
 */

import { useState } from 'react';
import { useNavigate } from '../../../lib/router/index.js';
import { AudioWaveform, Loader2 } from '../../icons';
import { createDawSession } from '../../../services/apiDaw.js';
import { GHOST_BTN } from '../designerStyles';
import { newLane, synthSourceBpm } from './dawLaneStarters.js';

export default function OpenCodeInDaw({ code, title, disabled = false }) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const open = async () => {
    setBusy(true);
    setError('');
    try {
      const name = title.trim() || 'Synth part';
      const session = await createDawSession({
        title: name, bpm: synthSourceBpm(code) ?? 120, lanes: [newLane('synth', name, { synthSource: code })],
      }, { silent: true });
      navigate(`/music/daw/${encodeURIComponent(session.id)}`);
    } catch (err) {
      setError(err?.message || 'Could not open the code in the DAW');
      setBusy(false);
    }
  };
  return (
    <>
      <button type="button" className={GHOST_BTN} disabled={disabled || busy || !code.trim()} onClick={open}
        title="Start a DAW session with this Synth code as its first lane">
        {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <AudioWaveform className="h-4 w-4" />} Open in DAW
      </button>
      {error && <span role="alert" className="text-xs text-port-error">{error}</span>}
    </>
  );
}
