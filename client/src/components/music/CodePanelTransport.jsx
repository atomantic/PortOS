import { Loader2, Music, Save } from '../icons';
import toast from '../ui/Toast';
import { formatTimecode } from '../../lib/formatters';
import SuperColliderStage from './SuperColliderStage';
import { findStudioSections } from './studio/studioCode';
import StudioDeck from './studio/StudioDeck';
import { FIELD_CLASS, LABEL_CLASS, PRIMARY_BTN } from './designerStyles';
import StudioButton from './studio/StudioButton';

import { LANGUAGES, TAKE_SEC } from './codePanelLanguages';
import { goToLine } from './CodePanelEditor';

function FrameTransport({ frame, language, lang, hasCode, savePhase, saveButton, takeLength }) {
  const { frameRef, frameReady, frameState, frameTimeline, controls, paletteWarning } = frame;
  const playing = frameState === 'playing';
  return (
    <div className="order-3 min-w-0 space-y-2 @4xl:order-none">
      <iframe
        key={language}
        ref={frameRef}
        title={`${lang.label} ${lang.version} player`}
        // Opaque origin (no allow-same-origin): the LLM's code gets no access
        // to PortOS cookies, storage, or DOM. Do not widen this.
        sandbox="allow-scripts"
        allow="autoplay"
        srcDoc={lang.frameDoc}
        className="h-10 w-full rounded border border-port-border bg-port-bg"
      />
      <div className="grid gap-3">
        <StudioDeck
          timeline={frameTimeline}
          playing={playing}
          canPlay={frameReady && hasCode && !savePhase}
          canStop={frameReady && savePhase !== 'uploading' && (playing || frameState === 'blocked' || savePhase === 'recording')}
          playingLabel="Re-run"
          controls={controls}
          engineInfo={`${lang.label} ${lang.version}`}
        />
      </div>
      <div className="flex flex-wrap items-end gap-2">
        {saveButton}
      </div>
      {frameState === 'blocked' && (
        <p className="text-xs text-port-warning">The browser is holding audio back. Click “Enable audio” in the player above.</p>
      )}
      {language === 'strudel' && paletteWarning && (
        <p role="status" className="text-xs text-port-warning">{paletteWarning}</p>
      )}
      <p className="text-xs text-port-text-muted">
        Saving plays the code in real time while it records, so a {takeLength}s take takes that long.
      </p>
    </div>
  );
}

function ScoreTransport({ score, busy, disabled, code, editorRef, loadDemoSong, saveButton, takeLength }) {
  const { songKey, scorePlayback, laneNames, editWindows, canEditWindows } = score;
  const lang = LANGUAGES.synth;
  return (
    <>
      <StudioDeck
        key={songKey}
        score={scorePlayback?.score ?? null}
        peaks={scorePlayback?.peaks ?? null}
        error={scorePlayback?.error ?? ''}
        warning={scorePlayback?.warning ?? ''}
        playing={!!scorePlayback?.playing}
        paused={!!scorePlayback?.paused}
        busy={!!scorePlayback?.busy}
        canPlay={!!scorePlayback?.canPlay}
        controls={scorePlayback?.controls}
        engineInfo={scorePlayback?.info ?? ''}
        onLocate={(name) => {
          const section = findStudioSections(code, laneNames).find((item) => item.name === name);
          const editor = editorRef.current;
          if (!section || !editor) { toast.error('No separate declaration for this lane'); return; }
          goToLine(editor, section.startLine + 1);
        }}
        onEditWindows={editWindows}
        canEditWindows={canEditWindows}
      />
      <div className="order-5 min-w-0 space-y-2 @4xl:order-none">
        <div className="flex flex-wrap items-end gap-2">
          {[lang.demo, ...(lang.moreDemos || [])].map((demo, index, demos) => (
            // Off, not disabled: a loaded demo that drops focus to the page loses the keyboard's place.
            <StudioButton
              key={demo.title}
              off={disabled || busy || code === demo.song}
              primary={!code.trim() && index === 0}
              onClick={() => loadDemoSong('synth', undefined, demo)}
            >
              <Music className="h-4 w-4" />
              <span>{demos.length > 1 ? `Demo: ${demo.title}` : 'Demo song'}</span>
            </StudioButton>
          ))}
          {saveButton}
        </div>
        {!scorePlayback?.score && (
          <p className="text-xs text-port-text-muted">Play the song before saving a take.</p>
        )}
        {scorePlayback?.error && (
          <p role="status" className="text-xs text-port-text-muted">Fix the compile error before saving. The broken edit is not recorded.</p>
        )}
        <p className="text-xs text-port-text-muted">
          {`Save renders ${takeLength}s from the accepted song.`}
        </p>
      </div>
    </>
  );
}

function SaveTake({ isScoreEngine, score, frame, code, take, disabled, recordedSec, takeSec }) {
  const { scorePlayback } = score;
  const { savePhase } = take;
  const ready = isScoreEngine
    ? scorePlayback?.score && scorePlayback.source === code && !scorePlayback.error
    : frame.frameReady && code.trim();
  return (
    <>
      <button
        type="button"
        onClick={isScoreEngine ? score.saveScoreTake : frame.save}
        disabled={disabled || take.saveBlocked || !ready}
        className={PRIMARY_BTN}
      >
        {savePhase ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
        <span>{savePhase === 'recording' ? 'Recording…' : savePhase === 'uploading' ? 'Saving…' : 'Save as take'}</span>
      </button>
      {savePhase === 'recording' && (
        <span className={`${isScoreEngine ? 'pb-2 ' : ''}text-xs font-mono tabular-nums text-port-text-muted`}>
          {formatTimecode(recordedSec)}{' / '}{formatTimecode(takeSec)}
        </span>
      )}
    </>
  );
}

export function TakeLengthField({ fixedLengthSec, serverRendered, isScoreEngine, maxTakeSec, lengthInput, lengthTypedRef, setLengthInput, locked }) {
  return (
    <>
      {fixedLengthSec ? (
        <p className="self-end pb-2 text-xs text-port-text-muted">{fixedLengthSec}s, the film&apos;s length</p>
      ) : (
        <label htmlFor="music-code-length" className="block">
          <span className={LABEL_CLASS}>{serverRendered ? 'Render length (sec)' : 'Take length (sec)'}</span>
          <input
            id="music-code-length"
            type="number"
            min={isScoreEngine ? 1 : TAKE_SEC.MIN}
            max={isScoreEngine ? undefined : maxTakeSec}
            value={lengthInput}
            onChange={(event) => {
              lengthTypedRef.current = true;
              setLengthInput(event.target.value);
            }}
            disabled={locked}
            className={`${FIELD_CLASS} sm:w-28`}
          />
        </label>
      )}
    </>
  );
}

export function CodePanelTransport({ trackId, resolveTrackId, code, description, title, disabled, onRendered, frame,
  language, lang, hasCode, score, editorRef, busy, loadDemoSong, take, locked, writing, takeLength, serverRendered,
  isScoreEngine, allowParts }) {
  const canSaveTo = !!trackId || !!resolveTrackId;
  const saveButton = (
    <SaveTake isScoreEngine={isScoreEngine} score={score} frame={frame} code={code}
      take={take} disabled={locked || !canSaveTo} recordedSec={take.recordedSec} takeSec={take.takeSec} />
  );

  if (serverRendered) {
    return (
      <div className="min-w-0 space-y-3">
        <SuperColliderStage
          code={code}
          durationSec={takeLength}
          allowParts={allowParts}
          trackId={trackId}
          resolveTrackId={resolveTrackId ? take.ensureTrackId : null}
          description={description}
          title={title}
          disabled={disabled || take.saveBlocked || !!writing}
          onRendered={onRendered}
        />
      </div>
    );
  }
  if (isScoreEngine) {
    return (
      <ScoreTransport score={score} code={code} editorRef={editorRef} busy={busy} disabled={disabled}
        loadDemoSong={loadDemoSong} saveButton={saveButton} takeLength={takeLength} />
    );
  }
  return (
    <FrameTransport frame={frame} language={language} lang={lang} hasCode={hasCode} savePhase={take.savePhase}
      saveButton={saveButton} takeLength={takeLength} />
  );
}
