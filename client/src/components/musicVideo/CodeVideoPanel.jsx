import { compactButtonClass as buttonCls } from './controlClasses.js';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from '../../lib/router/index.js';
import { Film, RotateCcw } from '../icons';
import toast from '../ui/Toast';
import useDefaultModel, { defaultModelSelection } from '../../hooks/useDefaultModel';
import { DefaultModelRunsOn } from '../models/DefaultModelWidget';
import { shouldIgnoreGlobalKey } from '../../lib/a11yKeyboard.js';
import useGeneratedPreview from '../../hooks/useGeneratedPreview.js';
import { generateMusicVideoCode, getMusicVideoCodeDocument, regenerateMusicVideoCodeSection } from '../../services/apiMusicVideo.js';

const inputCls = 'block w-full rounded border border-port-border bg-port-card px-2 py-1.5 text-sm placeholder-port-text-muted focus:outline-none focus:ring-2 focus:ring-port-accent disabled:opacity-50';

/**
 * Preview and generation for a code-rendered music video (#9076).
 * The selected section is `?section=`, bound to a labeled select (#10163).
 * Generation is gated on storyboard approval with inline reason (#10163).
 * Sections with generated code are marked in the select (#10163).
 */
export default function CodeVideoPanel({ project, audioUrl, onProject, productionReadiness }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const [doc, setDoc] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(null);
  const [t, setT] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [looping, setLooping] = useState(false);
  const audioRef = useRef(null);
  const tRef = useRef(0);
  const defaultModel = useDefaultModel();
  const selection = defaultModelSelection(defaultModel);

  useEffect(() => {
    let active = true;
    setError('');
    if (project.importedCodeInert) { setDoc(null); return () => { active = false; }; }
    getMusicVideoCodeDocument(project.id, { silent: true })
      .then((next) => { if (active) setDoc(next); })
      .catch((err) => { if (active) setError(err?.message || 'Could not build the code preview'); });
    return () => { active = false; };
  }, [project.id, project.composition?.codeVideo?.generatedAt, project.importedCodeInert]);

  const sections = useMemo(() => doc?.song?.sections || doc?.timeline?.sections || [], [doc]);
  const fps = doc?.fps || 24;
  const duration = doc?.durationSec || 0;
  const requested = searchParams.get('section');
  const section = sections.find((item) => item.id === requested) || sections[0] || null;

  const requestedSectionRef = useRef(section?.id);
  useEffect(() => {
    requestedSectionRef.current = section?.id;
  }, [section?.id]);

  useEffect(() => {
    if (!section || requested === section.id) return undefined;
    setSearchParams((prev) => {
      if (!requested && prev.has('section')) return prev;
      const next = new URLSearchParams(prev);
      next.set('section', section.id);
      return next;
    }, { replace: true });
    return undefined;
  }, [section, requested, setSearchParams]);

  const revision = String(project.composition?.codeVideo?.generatedAt || '');
  const request = useMemo(() => ({ kind: 'music-video-code', projectId: project.id, revision }), [project.id, revision]);
  const preview = useGeneratedPreview({ active: !project.importedCodeInert, request });

  const seek = useCallback((time) => {
    const next = Math.min(Math.max(0, time), duration || time);
    tRef.current = next;
    setT(next);
    preview.seek(next);
    if (audioRef.current && Math.abs((audioRef.current.currentTime || 0) - next) > 0.05) {
      audioRef.current.currentTime = next;
    }
  }, [duration, preview.seek]);

  useEffect(() => {
    const step = (dir) => seek(tRef.current + dir / fps);
    const jump = (dir) => {
      if (!sections.length) return;
      const index = Math.max(0, sections.findIndex((item) => item.id === requestedSectionRef.current));
      const next = sections[(index + dir + sections.length) % sections.length];
      requestedSectionRef.current = next.id;
      setSearchParams((prev) => {
        const params = new URLSearchParams(prev);
        params.set('section', next.id);
        return params;
      }, { replace: true });
      seek(next.startSec || 0);
    };
    const onKey = (event) => {
      if (shouldIgnoreGlobalKey(event)) return;
      if (event.key === ',' || event.key === '.') {
        event.preventDefault();
        if (audioRef.current) audioRef.current.pause();
        setPlaying(false);
        step(event.key === '.' ? 1 : -1);
      } else if (event.key === '[' || event.key === ']') {
        event.preventDefault();
        jump(event.key === ']' ? 1 : -1);
      } else if (event.key === 'l' || event.key === 'L') {
        event.preventDefault();
        setLooping((value) => !value);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [seek, fps, sections, setSearchParams]);

  useEffect(() => {
    if (!playing) return undefined;
    let handle = 0;
    let posted = -1;
    const tick = () => {
      const audio = audioRef.current;
      if (!audio) return;
      let time = audio.currentTime || 0;
      if (looping && section && time >= section.endSec) {
        time = section.startSec || 0;
        audio.currentTime = time;
      }
      const frameIndex = Math.floor(time * fps + 1e-9);
      if (frameIndex !== posted) {
        posted = frameIndex;
        tRef.current = time;
        setT(time);
        preview.seek(time);
      }
      handle = requestAnimationFrame(tick);
    };
    handle = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(handle);
  }, [playing, looping, section, fps, preview.seek]);

  // Compute readiness and generated sections (#10163)
  const generatedSectionIds = useMemo(
    () => new Set((project?.composition?.codeVideo?.sections || []).map((s) => s.id)),
    [project?.composition?.codeVideo?.sections],
  );

  // Server-computed readiness: approval freshness included, null while loading.
  const canGenerate = productionReadiness?.storyboard?.approved ?? false;
  const generateDisabledReason = !canGenerate ? 'Approve the storyboard first' : null;

  const run = async (sectionId) => {
    setBusy(sectionId || 'all');
    const body = {
      ...(selection.providerId ? { providerId: selection.providerId } : {}),
      ...(selection.model ? { model: selection.model } : {}),
      ...(selection.effort ? { effort: selection.effort } : {}),
    };
    const task = sectionId
      ? regenerateMusicVideoCodeSection(project.id, sectionId, body, { silent: true })
      : generateMusicVideoCode(project.id, body, { silent: true });
    const result = await Promise.resolve(task).catch((err) => {
      toast.error(err?.message || 'Code video generation failed');
      return null;
    });
    setBusy(null);
    if (result?.project) onProject(result.project);
  };

  const togglePlay = () => {
    const audio = audioRef.current;
    if (!audio) { setPlaying((value) => !value); return; }
    if (playing) { audio.pause(); setPlaying(false); return; }
    audio.play?.()?.catch?.(() => {});
    setPlaying(true);
  };

  return (
    <section className="mt-3 space-y-2 rounded-lg border border-port-border bg-port-bg p-2" aria-label="Code-rendered preview">
      {project.importedCodeInert && <details open><summary>Imported source (inert)</summary>
        {(project.composition?.codeVideo?.sections || []).map(item => <div key={item.id}><p>{item.id}</p><pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-xs">{item.source}</pre></div>)}
      </details>}
      <div className="flex flex-wrap items-end gap-2">
        <DefaultModelRunsOn />
        <p className="text-xs text-port-text-muted">Nothing is sent until you click.</p>
        {sections.length > 0 && (
          <div>
            <label htmlFor="mv-code-section" className="block text-xs text-port-text-muted mb-0.5">Section to regenerate</label>
            <select id="mv-code-section" className={inputCls} value={section?.id || ''}
              onChange={(e) => {
                if (e.target.value) {
                  setSearchParams((prev) => {
                    const next = new URLSearchParams(prev);
                    next.set('section', e.target.value);
                    return next;
                  }, { replace: true });
                }
              }}>
              {sections.map((sec) => (
                <option key={sec.id} value={sec.id}>
                  {sec.label || sec.id}{generatedSectionIds.has(sec.id) ? ' · generated' : ' · default'}
                </option>
              ))}
            </select>
          </div>
        )}
        <button type="button" className={`port-btn port-btn-primary ${buttonCls}`} disabled={!!busy || !doc || !canGenerate}
          onClick={() => run(null)}>
          <Film size={14} /> {busy === 'all' ? 'Generating…' : 'Generate code video'}
        </button>
        <button type="button" className={buttonCls} disabled={!!busy || !section || !canGenerate}
          onClick={() => run(section.id)}>
          <RotateCcw size={14} /> {busy && busy !== 'all' ? 'Regenerating…' : 'Regenerate section'}
        </button>
      </div>
      {generateDisabledReason && <p className="text-xs text-port-error" role="status">{generateDisabledReason}</p>}
      {error && <p className="text-xs text-port-error" role="alert">{error}</p>}
      {(preview.status === 'unavailable' || preview.status === 'error') && (
        <p className="text-xs text-port-error" role="alert">{preview.reason || 'Isolated preview is unavailable.'}</p>
      )}
      {preview.pageError && <p className="text-xs text-port-error break-words" role="alert">{preview.pageError}</p>}
      <div title="Code-rendered preview" className="overflow-hidden rounded border border-port-border bg-black" style={{ aspectRatio: doc?.width && doc?.height ? `${doc.width} / ${doc.height}` : '16 / 9', maxHeight: '70vh' }}>
        {preview.frameUrl ? (
          <img alt="" src={preview.frameUrl} className="h-full w-full object-contain" />
        ) : (
          <p className="p-3 text-xs text-port-text-muted">{error || preview.status === 'error' ? '' : 'Building the preview…'}</p>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {doc && (preview.status === 'idle' || preview.pageError) && <button type="button" className={buttonCls} onClick={preview.resume}>{preview.pageError ? 'Reload preview' : 'Resume preview'}</button>}
        <button type="button" className={buttonCls} onClick={togglePlay} disabled={!doc}>{playing ? 'Pause' : 'Play'}</button>
        <button type="button" className={buttonCls} aria-pressed={looping} onClick={() => setLooping((value) => !value)}>
          {looping ? 'Looping section' : 'Loop section'}
        </button>
        <label htmlFor="mv-code-scrub" className="sr-only">Scrub preview</label>
        <input id="mv-code-scrub" type="range" min={0} max={duration || 0} step={1 / fps} value={Math.min(t, duration || 0)}
          onChange={(e) => { if (audioRef.current) audioRef.current.pause(); setPlaying(false); seek(Number(e.target.value)); }}
          className="min-w-32 flex-1" />
        <span className="text-xs text-port-text-muted">{section ? section.label || section.id : 'No section'} · {t.toFixed(2)}s</span>
      </div>
      <p className="text-[11px] text-port-text-muted">, and . step one frame. [ and ] change section. l loops the section.</p>
      {audioUrl && <audio ref={audioRef} src={audioUrl} preload="none" className="hidden" />}
    </section>
  );
}
