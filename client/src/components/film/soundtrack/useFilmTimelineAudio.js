// Adapt Film's shot-relative cues to the shared timeline's absolute clock.

import { useMemo, useState } from 'react';
import { soundtrackTrackKey } from '../../../lib/filmScript.js';

export default function useFilmTimelineAudio(soundtrack, placed, audioUrl, recording, scenes) {
  const [lengths, setLengths] = useState({});
  const layers = useMemo(() => placed.map(track => ({
    id: soundtrackTrackKey(track), role: track.role, filename: track.filename, origin: track.origin, label: track.label || track.filename,
    volume: track.gain, muted: track.muted, startSec: track.startSec,
    durationSec: lengths[track.filename] ? Math.min(lengths[track.filename], track.endSec ?? Infinity) : track.endSec,
  })), [placed, lengths]);
  const monitorRows = [];
  if (audioUrl) monitorRows.push({ id: 'scratch', label: 'Scratch', detail: recording.name });
  if (scenes.some(shot => shot.clipVolume > 0)) monitorRows.push({ id: 'clips', label: 'Clip sound', detail: 'From shot clips' });
  return {
    layers, monitorRows,
    keys: [...layers.map(layer => 'layer:' + layer.id), ...monitorRows.map(row => row.id)],
    setDuration: (file, seconds) => {
      if (Number.isFinite(seconds) && seconds > 0) setLengths(prev => ({ ...prev, [file]: seconds }));
    },
    // Each timeline gesture edits one row. Preserve the original track's
    // voice metadata and anchor, even when two cues use the same file.
    edit: next => {
      for (const layer of layers) {
        const edited = next.find(row => row.id === layer.id);
        if (!edited) return soundtrack.remove(layer.id);
        if (layer === edited) continue;
        const fields = {};
        const source = soundtrack.tracks.find(item => soundtrackTrackKey(item) === layer.id);
        // A track that follows the shots is placed by them.
        if (layer.startSec !== edited.startSec && !source.followShots) {
          const anchor = layer.startSec - source.offsetSec;
          fields.offsetSec = Math.max(0, Math.round((edited.startSec - anchor) * 1000) / 1000);
        }
        if (layer.volume !== edited.volume) fields.gain = edited.volume;
        if (layer.muted !== edited.muted) fields.muted = edited.muted;
        if (layer.label !== edited.label) fields.label = edited.label;
        if (Object.keys(fields).length) soundtrack.patch(layer.id, fields);
        return;
      }
    },
  };
}
