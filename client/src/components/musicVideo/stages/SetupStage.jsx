import { useState } from 'react';
import TrackPanel from '../TrackPanel.jsx';
import AnalysisPanel from '../AnalysisPanel.jsx';
import LyricsPanel from '../LyricsPanel.jsx';
import LyricTimingCheck, { InstrumentalSongChoice } from '../LyricTimingCheck.jsx';
import LyricSheetCheck from '../LyricSheetCheck.jsx';
import LyricOverlaySetting from '../LyricOverlaySetting.jsx';
import ReviseSongCard from '../ReviseSongCard.jsx';
import { AnalyzeAction, MidiAction } from '../ProjectActionGroups.jsx';
import { Check } from '../../icons';
import { lyricSetupState, projectHasAudio } from '../../../lib/musicVideoStages.js';

/** One numbered step of Song & lyrics, with a done state beside its title. */
function SongStep({ id, number, title, done, children }) {
  return (
    <section id={id} aria-label={`Step ${number}: ${title}`} className="min-w-0 space-y-2 rounded-lg border border-port-border p-2">
      <h3 className="flex items-center gap-2 text-sm font-medium">
        <span aria-hidden="true" className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-xs ${done ? 'bg-port-success text-white' : 'bg-port-border text-port-text-muted'}`}>
          {done ? <Check size={12} /> : number}
        </span>
        {number}. {title}
        <span className={`text-xs font-normal ${done ? 'text-port-success' : 'text-port-text-muted'}`}>{done ? 'Done' : 'To do'}</span>
      </h3>
      {children}
    </section>
  );
}

/** Whole-song word alignment; the page's handler is silent, so errors surface here. */
function AlignWords({ disabled, aligning, status, aligned, onAlign }) {
  const [error, setError] = useState('');
  const run = () => {
    setError('');
    // The isolated vocal is the default alignment source; a missing stem is separated first.
    Promise.resolve(onAlign(null, { separateVocals: true })).catch((err) => setError(err?.message || 'Could not align the words to the vocal. Try again.'));
  };
  return (
    <>
      <p className="text-xs text-port-text-muted">
        {aligned ? 'Every word is placed. Watch the playthrough below, fine-tune any line in step 3, then confirm.'
          : 'The words are placed on the isolated vocal on their own once the song has lyrics.'}
      </p>
      <button type="button" onClick={run} disabled={aligning || disabled}
        className="min-h-[44px] rounded border border-port-border bg-port-bg px-2 py-1.5 text-sm text-port-accent disabled:opacity-50 pointer-fine:sm:min-h-0">
        {aligning ? 'Aligning…' : aligned ? 'Re-align all words' : 'Align all words'}
      </button>
      {status && (
        <div role="status" className="flex flex-wrap items-center gap-2 text-xs text-port-text-muted">
          <span>{status.label}{status.percent > 0 ? ` ${status.percent}%` : ''}</span>
          <button type="button" onClick={status.onCancel}
            className="min-h-[44px] rounded border border-port-border px-2 text-port-error pointer-fine:sm:min-h-0">Cancel</button>
        </div>
      )}
      {error && <p role="alert" className="text-xs text-port-error">{error}</p>}
    </>
  );
}

/**
 * Song: the track, its analysis, the lyrics, and their word timing — four
 * numbered parts, each marked done or to do, all open. Above them, Revise song
 * brings in a new take mid-project and carries the board across to it.
 * Writing new lyrics for a Suno take, the vocal stem, MIDI and timing revisions
 * live in Project settings › Audio; the render style and services in Project
 * settings › Project.
 */
export default function SetupStage({ board }) {
  const {
    project, tracks, trackName, audioFilename, locked, youtube, midi, midiBound, renderBound, tempo, busy,
    importingLyrics, aligningLyrics, alignStatus,
  } = board;
  const cues = project.lyricCues || [];
  const aligned = cues.length > 0 && cues.every((cue) => cue.words?.length);
  const lyrics = lyricSetupState(project, board.productionReadiness);
  return (
    <fieldset disabled={locked} className="min-w-0">
      <div id="mv-track" className="space-y-2">
        {projectHasAudio(project) && (
          <ReviseSongCard
            project={project}
            tracks={tracks}
            disabled={renderBound || midiBound}
            retime={board.retimeStatus}
            onRevised={board.onSongRevised}
            onRetime={board.onRetimeSong}
            onUpdated={board.replaceProject}
            onTrackImported={board.onTrackImported}
          />
        )}
        <SongStep number={1} title="Track" done={projectHasAudio(project)}>
          <TrackPanel
            project={project}
            tracks={tracks}
            trackLibrary={board.trackLibrary}
            trackName={trackName}
            audioFilename={audioFilename}
            youtube={youtube}
            renderBound={renderBound}
            midiBound={midiBound}
            onChangeTrack={board.onChangeTrack}
          />
        </SongStep>
        <SongStep id="mv-analyze" number={2} title="Analyze" done={Boolean(project.audioAnalysis)}>
          <AnalyzeAction project={project} busy={busy} onAnalyze={board.onAnalyze} />
          {projectHasAudio(project) && (midiBound || project.midiTranscriptionError
            ? <MidiAction project={project} midi={midi} midiBound={midiBound} />
            : <p className="text-xs text-port-text-muted">{project.midiTranscription ? 'MIDI transcription ready' : 'MIDI transcription · Never run'}</p>)}
          <AnalysisPanel
            projectId={project.id}
            onUpdated={board.replaceProject}
            audioAnalysis={project.audioAnalysis}
            scenes={project.scenes || []}
            tempo={tempo}
            onReanalyze={board.onAnalyze}
            analyzing={busy.analyzing}
          />
        </SongStep>
        <SongStep number={3} title="Lyrics" done={cues.length > 0 || lyrics.instrumental}>
          {board.productionReview && (
            <InstrumentalSongChoice project={project} review={board.productionReview} planning={board.planningDraft} disabled={locked} />
          )}
          <LyricsPanel
            inline
            project={project}
            onEditLocal={board.editProjectLocal}
            onSave={board.saveProjectFields}
            onImport={board.onImportLyrics}
            onImportTrack={board.onImportTrackLyrics}
            importing={importingLyrics}
            onAlign={board.onAlignLyrics}
            aligning={aligningLyrics}
          />
        </SongStep>
        <SongStep id="mv-lyric-timing" number={4} title="Time and verify" done={lyrics.verified || lyrics.ok}>
          <LyricOverlaySetting key={`overlay-${project.id}`} project={project} onUpdated={board.replaceProject} />
          {!lyrics.instrumental && (
            <AlignWords
              disabled={cues.length === 0 || !projectHasAudio(project)}
              aligning={aligningLyrics}
              status={alignStatus}
              aligned={aligned}
              onAlign={board.onAlignLyrics}
            />
          )}
          {!lyrics.instrumental && <LyricSheetCheck key={`sheet-${project.id}`} project={project} audioFilename={audioFilename} aligning={aligningLyrics} onEditLocal={board.editProjectLocal} onSave={board.saveProjectFields} />}
          {board.productionReview && (
            <LyricTimingCheck key={`timing-${project.id}-${lyrics.instrumental ? 'instrumental' : 'vocal'}`} project={project} review={board.productionReview} planning={board.planningDraft} disabled={locked}
              audioUrl={board.audioUrl} aligning={aligningLyrics} onAlign={board.onAlignLyrics}
              onEditLocal={board.editProjectLocal} onSave={board.saveProjectFields} />
          )}
        </SongStep>
      </div>
    </fieldset>
  );
}
