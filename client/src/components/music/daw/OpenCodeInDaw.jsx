/**
 * OpenCodeInDaw — the DAW code editor's arrangement handoff: a new DAW session holding the
 * editor's PortOS Synth or SuperCollider code as its first lane. A Synth lane
 * keeps the code's own tempo. The session is created only when the button is
 * pressed.
 */

import { useState } from 'react';
import { useNavigate } from '../../../lib/router/index.js';
import { AudioWaveform, Loader2 } from '../../icons';
import { createDawSession } from '../../../services/apiDaw.js';
import { GHOST_BTN } from '../designerStyles';
import { newLane, synthSourceBpm } from './dawLaneStarters.js';

/** The Code studio languages the DAW has a lane for. */
export const DAW_CODE_LANGUAGES = ['synth', 'supercollider'];

export default function OpenCodeInDaw({ code, language, title, disabled = false }) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const open = async () => {
    setBusy(true);
    setError('');
    try {
      const synth = language === 'synth';
      const name = title.trim() || (synth ? 'Synth part' : 'SuperCollider part');
      const lane = synth ? newLane('synth', name, { synthSource: code }) : newLane('supercollider', name, { scSource: code });
      const session = await createDawSession({
        title: name, bpm: (synth && synthSourceBpm(code)) || 120, lanes: [lane],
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
        title="Start a DAW session with this code as its first lane">
        {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <AudioWaveform className="h-4 w-4" />} Arrange source
      </button>
      {error && <span role="alert" className="text-xs text-port-error">{error}</span>}
    </>
  );
}
