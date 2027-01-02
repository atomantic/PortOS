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

  const hasAudio = (track) => Boolean(track.audioFilename || track.renders?.length);

  // A failed upload can still have reached the server, and the track can be gone since.
  const checkTrack = async () => {
    try {
      uploaded = hasAudio(await getTrack(trackId, { silent: true }));
    } catch (err) {
      if (err?.status !== 404) throw err;
      trackId = null;
    }
  };

  const removeEmptyTrack = async () => {
    const id = trackId;
    if (!id || uploaded) return;
    trackId = null;
    try {
      const track = await getTrack(id, { silent: true });
      if (!hasAudio(track)) await deleteTrack(id, { silent: true });
    } catch (err) {
      if (err?.status !== 404) toast.error(`The empty track "${title}" could not be removed. Delete it from its Track panel in the DAW.`);
    }
  };

  return {
    /** Create the track, upload `makeFile()` to it, then `then(trackId)`; finished steps are not repeated. */
    async run(name, makeFile, then) {
      running = true;
      try {
        if (trackId && !uploaded) await checkTrack();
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
