// Coordinate recording silence, preview-only solo and saved layer mutes across the Film and Music Video editors.

import { createContext, useCallback, useContext, useMemo, useState } from 'react';

export const EditorAudioContext = createContext(null);
export const useEditorAudio = () => useContext(EditorAudioContext);

// Only a layer's own mute is saved. The song, production sound and scratch
// recording are monitor inputs. Solo and the recording override never write.
export function useEditorMonitor(identity, keys) {
  const [silent, setSilent] = useState(false);
  const [solo, setSolo] = useState(null);
  const [muted, setMuted] = useState([]);
  const [owner, setOwner] = useState(identity);
  if (owner !== identity) {
    setOwner(identity);
    setSolo(null);
    setMuted([]);
    setSilent(false);
  } else if (solo && !keys.includes(solo)) setSolo(null);
  const toggleSolo = useCallback(key => setSolo(active => active === key ? null : key), []);
  const toggleMute = useCallback(key => setMuted(list => list.includes(key) ? list.filter(item => item !== key) : [...list, key]), []);
  const quiet = useCallback(
    (key, saved = false) => silent || (solo ? solo !== key : saved || muted.includes(key)),
    [silent, solo, muted],
  );
  return useMemo(() => ({
    silent, setSilent, solo, muted, toggleSolo, toggleMute, quiet,
  }), [silent, solo, muted, toggleSolo, toggleMute, quiet]);
}
