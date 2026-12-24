/**
 * One piece of new audio on its way into the music library. It remembers the
 * track it created, so another try uploads to that track, or uploads nothing
 * once the audio is there. `drop()` removes the track if it never got audio.
 */

import { createTrack, deleteTrack, getTrack, uploadTrackAudio } from '../../../services/apiTracks.js';
import toast from '../../ui/Toast';

export function createAudioSave() {
  let trackId = null;
  let title = '';
  let uploaded = false;
  let running = false;
  let dropped = false;

  const removeEmptyTrack = async () => {
    const id = trackId;
    if (!id || uploaded) return;
    trackId = null;
    try {
      // A failed upload can still have reached the server.
      const track = await getTrack(id, { silent: true });
      if (!track.audioFilename && !track.renders?.length) await deleteTrack(id, { silent: true });
    } catch (err) {
      if (err?.status !== 404) toast.error(`The empty track "${title}" could not be removed. Delete it in Tracks.`);
    }
  };

  return {
    /** Create the track, upload `makeFile()` to it, then `then(trackId)`; finished steps are not repeated. */
    async run(name, makeFile, then) {
      running = true;
      try {
        if (!uploaded) {
          const file = await makeFile();
          if (!trackId) {
            title = name.slice(0, 200);
            trackId = (await createTrack({ title }, { silent: true })).id;
          }
          const form = new FormData();
          form.append('track', file);
          await uploadTrackAudio(trackId, form, { silent: true });
          uploaded = true;
        }
        await then(trackId);
      } finally {
        running = false;
        if (dropped) removeEmptyTrack();
      }
    },
    drop() {
      dropped = true;
      if (!running) removeEmptyTrack();
    },
  };
}
