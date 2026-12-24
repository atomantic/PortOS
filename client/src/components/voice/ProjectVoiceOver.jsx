// Shared dialogue authoring and mix audition for Music Video and Creative Director.
import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import FormAlert from '../ui/FormAlert';
import { useEffect, useRef, useState } from 'react';
import useMounted from '../../hooks/useMounted.js';
import { Link } from '../../lib/router/index.js';
import { uuidv4 } from '../../lib/uuid.js';
import { renderVoiceOverLines, previewVoiceOverMix } from '../../services/apiPipelineAudio.js';
import VoicePicker from './VoicePicker.jsx';

const VOICED_TEXT_LIMIT = 2000;

const button = 'rounded border border-port-border px-2 py-1 hover:bg-port-border/40 disabled:opacity-50';
const field = 'min-w-0 rounded border border-port-border bg-port-bg px-2 py-1';
const EMPTY = [];
const valid = line => !isTextOverLimit(line.text, VOICED_TEXT_LIMIT) && !!(line.voice && line.text.trim()) && Number.isFinite(line.startSec) && Number.isFinite(line.gainDb);
const nearest = (grid, seconds) => grid.reduce((best, t) => Math.abs(t - seconds) < Math.abs(best - seconds) ? t : best);

function proposals(project) {
  let startSec = 0;
  const scenes = project.scenes || [...(project.treatment?.scenes || [])].sort((a, b) => a.order - b.order);
  return scenes.flatMap(scene => {
    const offset = scene.startSec ?? startSec;
    startSec += scene.durationSeconds || 0;
    return scene.voiceOverProposal ? [{ id: scene.sceneId, text: scene.voiceOverProposal, startSec: offset }] : [];
  });
}

export default function ProjectVoiceOver({ project, tool, saveProject, onUpdated, disabled = false, disabledReason }) {
  const saved = project.voiceOverLines || EMPTY;
  const [draft, setDraft] = useState(null);
  const [status, setStatus] = useState({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState(null);
  const guard = useRef(false);
  const active = useMounted();
  const lines = draft || saved;
  const locked = busy || disabled;
  const basis = JSON.stringify(saved);
  const duration = project.audioAnalysis?.durationSec || project.targetDurationSeconds || Math.max(60, ...lines.map(line => line.startSec || 0));
  const choices = proposals(project);
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);
  useEffect(() => {
    let current = true;
    const snapshot = JSON.parse(basis);
    if (snapshot.length) renderVoiceOverLines(snapshot, { inspect: true, silent: true })
      .then(result => { if (current) setStatus(Object.fromEntries(result.lines.map(line => [line.id, line]))); })
      .catch(err => { if (current) setError(err.message); });
    return () => { current = false; };
  }, [basis]);

  function change(next) {
    setDraft(next);
    setPreview(null);
    setError('');
  }
  function edit(id, patch) {
    change(lines.map(line => line.id === id ? { ...line, ...patch } : line));
  }
  function add(text = '', startSec = 0) {
    change([...lines, { id: uuidv4(), text, startSec, voice: lines.at(-1)?.voice || '', gainDb: 0, duck: true }]);
  }
  async function run(work) {
    if (guard.current) return;
    guard.current = true;
    setBusy(true);
    setError('');
    try { await work(); }
    catch (err) { if (active.current) setError(err.message); }
    finally {
      guard.current = false;
      if (active.current) setBusy(false);
    }
  }
  async function render(linesToRender, regenerateId) {
    const result = await renderVoiceOverLines(linesToRender, { silent: true, regenerateId });
    if (active.current) setStatus(old => ({ ...old, ...Object.fromEntries(result.lines.map(line => [line.id, line])) }));
  }
  const save = () => run(async () => {
    const updated = await saveProject(project.id, { voiceOverLines: lines }, { silent: true });
    if (!active.current) return;
    onUpdated(updated);
    setDraft(null);
    const changed = lines.filter(line => !saved.some(old => old.id === line.id && old.text === line.text && old.voice === line.voice));
    if (changed.length) await render(changed);
  });
  const audition = startSec => run(async () => {
    const blob = await previewVoiceOverMix(tool, project.id, Math.max(0, startSec - 1), { silent: true });
    if (active.current) setPreview(URL.createObjectURL(blob));
  });

  return <section aria-label="Voice-over" className="my-3 min-w-0 space-y-2 rounded border border-port-border p-3 text-sm">
    <h3 className="font-medium">Voice-over</h3>
    {disabled && disabledReason && <p className="text-port-text-muted">{disabledReason}</p>}
    {lines.map((line, i) => {
      const result = saved.some(old => old.id === line.id && old.voice === line.voice && old.text === line.text) ? status[line.id] : null;
      const lineErrorId = `voiceover-line-error-${line.id}`;
      return <fieldset key={line.id} disabled={locked} aria-describedby={result?.error ? lineErrorId : undefined} className="min-w-0 space-y-2 rounded border border-port-border p-2">
        <legend className="px-1">Line {i + 1}</legend>
        <label className="block">Spoken text<LimitedTextarea className={field + ' block w-full'} limit={VOICED_TEXT_LIMIT}
          value={line.text} onChange={e => edit(line.id, { text: e.target.value })} /></label>
        <VoicePicker value={line.voice} disabled={locked} onChange={voice => edit(line.id, { voice: voice || '' })}
          placeholder="Choose a local voice" previewText={line.text.slice(0, 500) || undefined} />
        <div className="flex flex-wrap items-center gap-2">
          <label>Start (s) <input type="number" min="0" max={86400} step="0.01" className={field + ' w-24'} value={line.startSec}
            onChange={e => edit(line.id, { startSec: e.target.value === '' ? '' : Number(e.target.value) })} /></label>
          <label>Gain (dB) <input type="number" min="-60" max="12" step="0.5" className={field + ' w-20'} value={line.gainDb}
            onChange={e => edit(line.id, { gainDb: e.target.value === '' ? '' : Number(e.target.value) })} /></label>
          <label><input type="checkbox" checked={line.duck} onChange={e => edit(line.id, { duck: e.target.checked })} /> Duck background</label>
        </div>
        <input aria-label={`Place line ${i + 1} on timeline`} type="range" min={0} max={duration} step={0.01}
          className="w-full touch-none" value={line.startSec || 0} onChange={e => edit(line.id, { startSec: Number(e.target.value) })} />
        <div className="flex flex-wrap items-center gap-2">
          {['beats', 'downbeats'].map(kind => project.audioAnalysis?.[kind]?.length > 0 && <button type="button" className={button} key={kind}
            onClick={() => edit(line.id, { startSec: nearest(project.audioAnalysis[kind], line.startSec) })}>Snap to {kind.slice(0, -1)}</button>)}
          <button type="button" className={button} disabled={!!draft} onClick={() => run(() => render([line], line.id))}>Regenerate line</button>
          <button type="button" className={button} disabled={!!draft} onClick={() => audition(line.startSec)}>Preview mix here</button>
          <button type="button" className={button} onClick={() => change(lines.filter(row => row.id !== line.id))}>Remove line</button>
          {result?.durationSec > 0 && <span>{result.durationSec.toFixed(2)} s</span>}
        </div>
        {result?.error && <FormAlert as="p" id={lineErrorId} className="text-port-error">{result.error} <Link to="/settings/voice" className="underline">Voice settings</Link></FormAlert>}
      </fieldset>;
    })}
    <div className="flex flex-wrap gap-2">
      <button type="button" className={button} disabled={locked || lines.length >= 64} onClick={() => add()}>Add line</button>
      {choices.map(choice => <button type="button" key={choice.id} className={button} disabled={locked || lines.length >= 64}
        onClick={() => add(choice.text, choice.startSec)}>Use suggestion at {choice.startSec}s · {choice.text}</button>)}
      {draft && <><button type="button" className={button} disabled={locked || !lines.every(valid)} onClick={save}>Save lines</button>
        <button type="button" className={button} disabled={locked} onClick={() => setDraft(null)}>Discard edits</button></>}
    </div>
    {error && <p role="alert" className="text-port-error">{error}</p>}
    {preview && <audio aria-label="Voice-over mix preview" className="max-w-full" src={preview} controls />}
  </section>;
}
