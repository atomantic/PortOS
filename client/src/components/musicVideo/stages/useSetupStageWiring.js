import { useState } from 'react';
import toast from '../../ui/Toast';
import {
  importMusicVideoLyrics,
  importMusicVideoTrackLyrics,
  saveMusicVideoCutBeforeSongChange,
  updateMusicVideoProject,
} from '../../../services/apiMusicVideo.js';
import { getTrack, trackAudioUrl } from '../../../services/apiTracks.js';
import useMusicVideoManualTempo from './useMusicVideoManualTempo.js';

/**
 * Song step (Setup): the track link, manual tempo, lyric import and word
 * alignment. The alignment, MIDI and render slots are page-wide (they outlive a
 * project switch); this binds them to the open project by id.
 */
export default function useSetupStageWiring({
  selected, tracks, midi, lyricAlign, renderTargetsSelected, replaceProject, prepareSong, onClone, saveOwnEdit,
}) {
  const [importingLyrics, setImportingLyrics] = useState(false);
  const tempo = useMusicVideoManualTempo({ project: selected, onUpdated: replaceProject });
  // `midiTargetsSelected` gates the track-change controls, since the .mid being
  // produced is of the CURRENT audio (mirrors renderTargetsSelected).
  const midiTargetsSelected = Boolean(selected?.activeMidiJob || (midi.active && selected && midi.context === selected.id));

  // Re-point the selected project at a different library track (the detail
  // view's "Change track" picker — previously there was no way to relink a
  // project's audio after creation at all).
  const handleChangeTrack = (trackId, { saveCut = false } = {}) => {
    if (!selected) return;
    // Preparation is already resolving the project's audio at kickoff;
    // relinking the track now would leave the project pointing at a NEW track
    // while the video that finishes rendering was produced from the OLD one.
    if (renderTargetsSelected) {
      toast.error('Wait for the current render to finish before changing the track');
      return;
    }
    // The track's concept is not in the library's summary rows, so read the chosen record. A failed
    // read leaves the concept uncopied (said so) and never blocks relinking.
    const conceptRead = getTrack(trackId, { silent: true }).then((record) => record?.concept || '', () => {
      toast.error("Could not read the new track's concept, so it was not copied");
      return '';
    });
    // The track's Suno style becomes the project's song style on the server.
    // The cut comes first: a track change that cannot be undone from one does not happen.
    const cut = saveCut ? saveMusicVideoCutBeforeSongChange(selected.id, { silent: true }) : null;
    Promise.all([conceptRead, cut])
      .then(([concept]) => {
        const patch = { trackId };
        if (concept && !selected.concept?.prompt) patch.concept = { ...(selected.concept || {}), prompt: concept };
        return updateMusicVideoProject(selected.id, patch, { silent: true });
      })
      .then((proj) => {
        replaceProject(proj);
        prepareSong(proj.id);
      })
      .catch((err) => toast.error(err?.message || 'Failed to change track'));
  };

  const handleImportLyrics = (body, onDone) => {
    const projectId = selected.id;
    setImportingLyrics(true);
    saveOwnEdit(projectId, (options) => importMusicVideoLyrics(projectId, body, options))
      .then(({ imported, format }) => {
        onDone?.();
        toast.success(`Imported ${imported} lyric line${imported === 1 ? '' : 's'} (${format})`);
        prepareSong(projectId);
      })
      .catch((err) => toast.error(err?.message || 'Lyric import failed'))
      .finally(() => setImportingLyrics(false));
  };
  // "Use track lyrics": replace the lines with the linked track's sheet.
  const handleImportTrackLyrics = () => {
    const projectId = selected.id;
    setImportingLyrics(true);
    saveOwnEdit(projectId, (options) => importMusicVideoTrackLyrics(projectId, { mode: 'replace' }, options))
      .then(({ imported, markers }) => {
        toast.success(`Imported ${imported} lyric line${imported === 1 ? '' : 's'}${markers ? ` and ${markers} section/direction marker${markers === 1 ? '' : 's'}` : ''} from the track`);
        prepareSong(projectId);
      })
      .catch((err) => toast.error(err?.message || 'Could not import the track lyrics'))
      .finally(() => setImportingLyrics(false));
  };
  // A re-align is a click (imports align through prepareSong). The panel shows
  // the alignment setup error itself, so this request stays silent.
  const handleAlignLyrics = (cueId, options) => lyricAlign.run(selected.id, cueId, options);
  // Revise song: show the new song here and follow its re-time job.
  const handleSongRevised = ({ project, retimeJobId, cut }) => {
    replaceProject(project);
    if (retimeJobId) lyricAlign.attach(retimeJobId, project.id);
    toast.success(`Song changed. The previous edit is saved as the cut “${cut.label}”.`);
  };
  const handleRetimeSong = () => lyricAlign.run(selected.id, null, { retimeSong: true })
    .catch((err) => toast.error(err?.message || 'Could not re-time to the new song'));
  // The slot is page-wide but the job belongs to one project: only that
  // project's Setup shows "Aligning…".
  const aligningLyrics = Boolean(lyricAlign.active && selected && lyricAlign.context?.projectId === selected.id);
  const alignStatus = aligningLyrics ? { label: lyricAlign.stageLabel, percent: lyricAlign.percent, onCancel: lyricAlign.cancel } : null;

  // The project's master audio file lives under data/music/ — either the linked
  // track's stored audio or the project's own uploaded file: the bare basename
  // (or null when the project has no audio yet) for the preview/download
  // controls; the bytes are served statically via trackAudioUrl().
  const audioFilename = selected.trackId
    ? tracks.find((t) => t.id === selected.trackId)?.audioFilename || null
    : selected.uploadedAudioFilename || null;
  const audioUrl = audioFilename ? trackAudioUrl(audioFilename) : null;

  return {
    audioUrl,
    // The board keys the Song step reads.
    board: {
      onForkSong: () => onClone({}, {}, true),
      audioFilename,
      audioUrl,
      midiBound: midiTargetsSelected,
      tempo,
      importingLyrics,
      aligningLyrics,
      alignStatus,
      onChangeTrack: handleChangeTrack,
      onImportLyrics: handleImportLyrics,
      onImportTrackLyrics: handleImportTrackLyrics,
      onAlignLyrics: handleAlignLyrics,
      onSongRevised: handleSongRevised,
      onRetimeSong: handleRetimeSong,
      retimeStatus: alignStatus,
    },
  };
}
