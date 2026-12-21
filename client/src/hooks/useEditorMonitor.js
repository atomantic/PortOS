// Coordinate recording silence, preview-only solo and saved layer mutes across the Film and Music Video editors.

import { createContext, useContext, useState } from 'react';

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
  return {
    silent, setSilent, solo, muted,
    toggleSolo: key => setSolo(active => active === key ? null : key),
    toggleMute: key => setMuted(list => list.includes(key) ? list.filter(item => item !== key) : [...list, key]),
    quiet: (key, saved = false) => silent || (solo ? solo !== key : saved || muted.includes(key)),
  };
}
