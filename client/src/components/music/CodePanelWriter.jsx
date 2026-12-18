import { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import { useRef, useState } from 'react';
import { Code2, Download, Loader2, Wand2 } from '../icons';
import { ComposerOptions, Audition } from './studio/ComposerOptions';
import toast from '../ui/Toast';
import ModelInputPreview from '../media/ModelInputPreview';
import { useModelInputPreview } from '../../hooks/useModelInputPreview';
import { formatCount } from '../../lib/formatters';
import { downloadBlob } from '../../lib/downloadBlob.js';
import { FIELD_CLASS, GHOST_BTN, LABEL_CLASS, PRIMARY_BTN } from './designerStyles';
import SynthAudioReference from './studio/SynthAudioReference.jsx';
import { previewMusicCode, writeMusicCode } from '../../services/apiMusic.js';
import { getRuns, getRunOutput } from '../../services/apiRuns.js';
import { MUSIC_CODE_MAX } from '../../../../server/lib/musicCodeLimits.js';

function WriteButtons({ write, writing, hasCode, disabled, constrained, canRevise, codeOverLimit, hasAudioReference }) {
  return (
    <div className="flex flex-wrap gap-2">
      <button type="button" onClick={() => write('fresh')} disabled={disabled || constrained} className={hasCode ? GHOST_BTN : PRIMARY_BTN}>
        {writing === 'fresh' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Code2 className="h-4 w-4" />}
        <span>{writing === 'fresh' ? 'Writing…' : hasAudioReference ? 'Write from reference' : hasCode ? 'Write from scratch' : 'Write the code'}</span>
      </button>
      {hasCode && (
        <button type="button" onClick={() => write('revise')} disabled={disabled || codeOverLimit || !canRevise} className={PRIMARY_BTN}>
          {writing === 'revise' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Wand2 className="h-4 w-4" />}
          <span>{writing === 'revise' ? 'Revising…' : 'Revise code'}</span>
        </button>
      )}
    </div>
  );
}

function Composer({ score, busy, disabled, code, writing, brief, filmTooLong, write }) {
  const { direction, setDirection, laneNames, loop, instructions, canRevise, variation, scorePlayback, shown,
    setVariation, refreshScore, replaceSong, history, setHistory } = score;
  return (
    <>
      <ComposerOptions score={scorePlayback?.engineScore} options={direction} onChange={setDirection} names={laneNames ?? []} loop={loop} disabled={busy || disabled} />
      {instructions.length > 4000 && <p role="alert">Direction exceeds 4,000 characters. Reduce the number of locked tracks.</p>}
      {!canRevise && !variation && <p role="status">Compile the original song before revising a selection.</p>}
      {variation && <Audition variation={variation} ready={scorePlayback?.source === shown && !scorePlayback.error}
        original={code} writing={!!writing}
        change={(next) => { setVariation(next); refreshScore(); }}
        again={variation.alternates.length < 4 && brief && !disabled && instructions.length <= 4000 && !filmTooLong
          ? () => write(variation.mode) : null}
        accept={() => replaceSong(variation.code)} discard={() => { setVariation(null); refreshScore(); }} />}
      {!!history.length && !variation && (
        <button type="button" disabled={busy || disabled} className={GHOST_BTN}
          onClick={() => { replaceSong(history[0]); setHistory(history.slice(1)); }}>
          Undo revision ({history.length})
        </button>
      )}
    </>
  );
}

function InputPreviews({ description, lyrics, scene, language, fixedLengthSec, score, synthStudio, previewRevision, code, enabled, audioReference }) {
  const { instructions, originalError, constrained } = score;
  const freshBody = {
    description: description.trim(), lyrics: lyrics.trim(), scene, guidance: instructions, language,
    ...(fixedLengthSec ? { durationSec: fixedLengthSec } : {}),
    ...(audioReference ? { audioReference } : {}),
  };
  const separateInputs = (synthStudio || previewRevision) && !!code.trim();
  const freshPreview = useModelInputPreview(previewMusicCode, freshBody, { enabled: separateInputs && enabled && !constrained });
  const sentPreview = useModelInputPreview(previewMusicCode, {
    ...freshBody,
    ...(separateInputs ? { current: code } : {}),
    ...(language === 'synth' && code.trim() && originalError ? { compileError: originalError } : {}),
  }, { enabled });

  const sentInput = <ModelInputPreview preview={sentPreview} prompt={description.trim()} />;
  if (!separateInputs) return sentInput;
  return (
    <>
      <details><summary className="cursor-pointer text-xs">Revision input</summary>{sentInput}</details>
      {!constrained && <details><summary className="cursor-pointer text-xs">New song input</summary>
        <ModelInputPreview preview={freshPreview} prompt={description.trim()} />
      </details>}
    </>
  );
}

export function useCodeWriter({ mountedRef, briefOverLimit, codeOverLimit, brief, description, lyrics, scene,
  fixedLengthSec, audioReference, code, language, providerId, model, effort, synthStudio, hasCode, replaceCode, score,
  writing, setWriting, writeError, setWriteError }) {
  const { instructions, originalError } = score;
  const [downloadableSource, setDownloadableSource] = useState(null);
  const [recovering, setRecovering] = useState(false);
  // Synchronous single-flight guard: `writing` state is not updated until the next render, so a
  // rapid double-click would otherwise start two billable LLM calls.
  const writingRef = useRef(false);
  const write = async (mode) => {
    if (briefOverLimit || (mode === 'revise' && codeOverLimit)) return;
    if (!brief) { toast.error('Write the musical description first'); return; }
    if (writingRef.current) return;
    writingRef.current = true;
    setWriteError('');
    setWriting(mode);
    const res = await writeMusicCode({
      ...(description.trim() ? { description: description.trim() } : {}),
      lyrics: lyrics.trim() || undefined,
      ...(scene.trim() ? { scene } : {}),
      ...(fixedLengthSec ? { durationSec: fixedLengthSec } : {}),
      guidance: instructions || undefined,
      ...(audioReference ? { audioReference } : {}),
      ...(mode === 'revise' && code.trim() ? { current: code } : {}),
      ...(mode === 'revise' && language === 'synth' && originalError ? { compileError: originalError } : {}),
      language,
      providerId: providerId || undefined,
      model: model || undefined,
      effort: effort || undefined,
    }, { silent: true }).catch((err) => {
      if (mountedRef.current) setWriteError(err?.message || 'Could not write the music code.');
      return null;
    });
    if (!mountedRef.current) return;
    writingRef.current = false;
    setWriting(null);
    if (!res) return;
    if (typeof res.code !== 'string' || !res.code.trim()) {
      setWriteError('The model returned no code. Try Write again.');
      return;
    }
    if (res.exceedsEditorLimit || isTextOverLimit(res.code, MUSIC_CODE_MAX)) {
      setDownloadableSource({ code: res.code, language });
      return;
    }
    setDownloadableSource(null);
    if (synthStudio && hasCode) score.audition(mode, res.code);
    else replaceCode(res.code);
  };

  const recoverLastRun = async () => {
    setRecovering(true);
    try {
      const history = await getRuns(20, 0, 'music-code', { silent: true });
      const latest = history.runs?.find((run) => run.success === true && run.id);
      if (!latest) { toast.error('No completed music-code run was found.'); return; }
      const output = await getRunOutput(encodeURIComponent(latest.id), { silent: true });
      if (!mountedRef.current) return;
      if (!output?.trim()) { toast.error('The latest completed run has no saved output.'); return; }
      downloadBlob(output, 'latest-music-code-run.txt', 'text/plain');
      if (latest.outputTruncated) toast.error('The saved run output was truncated by the provider.');
    } catch (err) {
      if (mountedRef.current) toast.error(err?.message || 'Could not recover the music-code run.');
    } finally {
      if (mountedRef.current) setRecovering(false);
    }
  };

  return { writeError, downloadableSource, recovering, writing, write, recoverLastRun };
}

export function CodePanelWriter({ writer, score, studio, synthStudio, previewRevision, briefField, hasCode, locked, serverRendered,
  referenceKey, audioReference, setReferenceSummary, guidance, setGuidance, disabled, busy, code, brief, filmTooLong,
  codeOverLimit, briefOverLimit, description, lyrics, scene, language, fixedLengthSec, providerPicker, lengthField }) {
  const { writeError, downloadableSource, recovering, writing, write, recoverLastRun } = writer;
  const { constrained, canRevise, instructions } = score;
  const guidanceField = (
    <label htmlFor="music-code-guidance" className="block">
      <span className={LABEL_CLASS}>Code guidance (optional)</span>
      <input
        id="music-code-guidance"
        value={guidance}
        onChange={(event) => setGuidance(event.target.value)}
        disabled={disabled}
        maxLength={4000}
        placeholder={hasCode ? 'Double the hats and add a filter sweep on the bass…' : 'Four-on-the-floor, a supersaw lead, 124 BPM…'}
        className={FIELD_CLASS}
      />
    </label>
  );
  const writeButtons = (
    <WriteButtons write={write} writing={writing} hasCode={hasCode} constrained={constrained} canRevise={canRevise}
      hasAudioReference={!!audioReference} codeOverLimit={codeOverLimit} disabled={locked || briefOverLimit || !brief || filmTooLong || instructions.length > 4000} />
  );
  const writeFeedback = (
    <>
      {writeError && <p role="alert" className="text-sm text-port-error">{writeError}</p>}
      {downloadableSource && (
        <div className="space-y-1">
          <p role="status" className="text-sm text-port-text-muted">
            The full result exceeds the editor’s {formatCount(MUSIC_CODE_MAX)}-character limit.
            The editor is unchanged. Download the source to keep working on it.
          </p>
          <button type="button" className={GHOST_BTN}
            onClick={() => downloadBlob(downloadableSource.code,
              downloadableSource.language === 'supercollider' ? 'generated-track.scd' : 'generated-track.js', 'text/plain')}>
            <Download className="h-4 w-4" />
            <span>Download generated source</span>
          </button>
        </div>
      )}
    </>
  );
  const sentInput = (
    <InputPreviews description={description} lyrics={lyrics} scene={scene} language={language} fixedLengthSec={fixedLengthSec}
      score={score} synthStudio={synthStudio} previewRevision={previewRevision} code={code} enabled={!!brief && !filmTooLong} audioReference={audioReference} />
  );
  // The studio keeps the AI in one compact block above the code; the panel spreads it over the top.
  return  studio ? (
    <div className="space-y-2">
      {typeof briefField === 'function' ? briefField({ hasCode, locked, serverRendered }) : briefField}
      {synthStudio && <SynthAudioReference key={referenceKey} summary={audioReference} onChange={setReferenceSummary} disabled={locked} />}
      {synthStudio && guidanceField}
      {synthStudio && <Composer score={score} busy={busy} disabled={disabled} code={code}
        writing={writing} brief={brief} filmTooLong={filmTooLong} write={write} />}
      <div className="flex flex-wrap items-center gap-2">
        {writeButtons}
        <div className="min-w-0">{providerPicker}</div>
      </div>
      {writeFeedback}
      <button type="button" className={GHOST_BTN} onClick={recoverLastRun} disabled={locked || recovering}>
        <Download className="h-4 w-4" />
        <span>{recovering ? 'Recovering…' : 'Download latest completed music-code run'}</span>
      </button>
      {sentInput}
    </div>
  ) : (
    <>
      <div className="grid gap-3 sm:grid-cols-[1fr_auto]">
        {guidanceField}
        {lengthField}
      </div>
      <div className="rounded border border-port-border bg-port-bg/60 p-3">
        <span className={LABEL_CLASS}>AI provider</span>
        {providerPicker}
      </div>
      {writeButtons}
      {writeFeedback}
      {sentInput}
    </>
  );

}
