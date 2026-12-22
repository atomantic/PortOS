import { useEffect, useRef, useState } from 'react';
import { coverageContactSheet } from '../../../services/apiPlanCoverage.js';
import { uploadGalleryImage } from '../../../services/apiImageVideo.js';
import { downloadBlob } from '../../../lib/downloadBlob.js';
import { captureFrame, referenceSheet, scanFrames, studyTimes } from './studyFrames.js';

export const control = 'w-full min-w-0 rounded border border-port-border bg-port-bg px-2 py-1.5 text-sm text-port-text';
const btn = 'port-btn port-btn-secondary text-xs';
const stamp = t => t.toFixed(2) + 's';

export default function StudyFrames({ filename, links, title, development, onUse }) {
  const ref = useRef(null);
  const uploads = useRef(new Map());
  const [candidates, setCandidates] = useState([]);
  const [selected, select] = useState([]);
  const [scan, setScan] = useState(0);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(null);
  const [duration, setDuration] = useState(0);
  const src = '/data/videos/' + encodeURIComponent(filename);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setCandidates([]);
    setError('');
    setStatus('Finding cuts locally…');
    coverageContactSheet({ filename, syncSec: 0, study: true }, { signal, silent: true }).then(async result => {
      if (signal.aborted) return;
      const times = studyTimes(result);
      setStatus('Reading ' + times.length + ' frames…');
      await scanFrames(src, times, signal, frame => {
        if (!signal.aborted) setCandidates(prev => [...prev, frame]);
      });
      if (!signal.aborted) setStatus((result.cuts === null ? 'Cut scan unavailable' : result.cuts.length + ' possible cuts') + ' · ' + times.length + ' frames. Choose a frame to seek, then keep the moment you want.');
    }).catch(err => {
      if (!signal.aborted) { setStatus(''); setError(err.message); }
    });
    return () => controller.abort();
  }, [filename, src, scan]);
  const seek = time => {
    const player = ref.current;
    player.pause();
    player.currentTime = Math.max(0, Math.min(time, duration - 0.001));
  };
  const change = next => { select(next); setSaved(null); };
  const keep = () => {
    try {
      const player = ref.current;
      player.pause();
      const frame = captureFrame(player, Math.min(player.videoWidth, 1920));
      if (selected.some(s => Math.abs(s.time - frame.time) < 0.01)) throw new Error('That frame is already in your selection.');
      change([...selected, { ...frame, role: 'Composition' }].sort((a, b) => a.time - b.time));
      setError('');
    } catch (err) { setError(err.message); }
  };
  const save = async () => {
    setError('');
    setSaving(true);
    try {
      const file = await referenceSheet(selected);
      const refs = [];
      for (const frame of selected) {
        if (!uploads.current.has(frame.time)) {
          const result = await uploadGalleryImage(frame.url.split(',')[1], { silent: true });
          uploads.current.set(frame.time, result.filename);
        }
        refs.push({ filename: uploads.current.get(frame.time), role: frame.role, time: frame.time });
      }
      const notes = [{ target: 'Study clip', text: filename }, ...refs.map(item => ({
        target: 'Study frame', text: item.filename + ' · ' + stamp(item.time) + ' · ' + item.role,
      }))];
      const response = await development.upload(file, { ...links, notes, kind: 'reference', title: ('Scene study · ' + title).slice(0, 200) });
      if (!response) throw new Error('Frames are in Media History. Retry to save the sheet.');
      setSaved({ file, refs });
    } catch (err) { setError(err.message); }
    finally { setSaving(false); }
  };
  return <div className="space-y-3">
    <div className="grid gap-3 md:grid-cols-2">
      <div className="min-w-0 space-y-2">
        <video src={src} ref={ref} aria-label="Scene study video" controls playsInline preload="auto" className="w-full rounded bg-black max-h-[40vh]"
          onLoadedMetadata={e => setDuration(e.currentTarget.duration)} onError={() => setError('Video unavailable. Check Media History.')} />
        <div className="flex flex-wrap gap-2">
          <button className={btn} onClick={() => seek(ref.current.currentTime - 0.1)} disabled={!duration}>−0.1s</button>
          <button className={btn} onClick={() => seek(ref.current.currentTime + 0.1)} disabled={!duration}>+0.1s</button>
          <button className={btn} disabled={!duration || saving || selected.length >= 8} onClick={keep}>Keep current frame</button>
        </div>
      </div>
      <div className="min-w-0 space-y-2">
        <p className="text-xs text-port-text-muted" role="status">{status}</p>
        <div className="grid max-h-[40vh] grid-cols-3 gap-1 overflow-auto">
          {candidates.map(frame => <button key={frame.time} disabled={!duration} className="min-w-0 rounded border border-port-border text-xs hover:border-port-accent" onClick={() => seek(frame.time)}>
            <img alt="" src={frame.url} className="w-full" />{stamp(frame.time)}
          </button>)}
        </div>
      </div>
    </div>
    {error && <p role="alert" className="text-port-error">{error} <button className={btn} onClick={() => setScan(n => n + 1)}>Rescan</button></p>}
    {selected.length > 0 && <>
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">{selected.map(frame => <div key={frame.time} className="space-y-1 rounded border border-port-border p-2">
        <img alt={'Frame at ' + stamp(frame.time)} src={frame.url} className="w-full rounded" />
        <div className="flex items-center justify-between gap-1 text-xs"><span>{stamp(frame.time)}</span>
          <button className={btn} disabled={saving} onClick={() => change(selected.filter(item => item !== frame))}>Remove</button></div>
        <input className={control} aria-label={'Role at ' + stamp(frame.time)} maxLength={100} disabled={saving} value={frame.role} onChange={e => change(selected.map(item => item === frame ? { ...item, role: e.target.value } : item))} />
      </div>)}</div>
      <div className="flex flex-wrap items-center gap-2">
        <button className="port-btn port-btn-primary" disabled={saving || development.busy || !!saved || selected.some(s => !s.role.trim())} onClick={save}>
          {saving ? 'Saving…' : saved ? 'Saved in Development' : 'Save sheet and frames'}
        </button>
        {saved && <>
          <button className={btn} onClick={() => onUse(saved.refs)}>Use as study references</button>
          <button className={btn} onClick={() => downloadBlob(saved.file, 'scene-study.jpg')}>Download sheet</button>
        </>}
      </div>
      <p className="text-xs text-port-text-muted">Individual frames go to Media History. Use From gallery on a shot to add one as a take.</p>
    </>}
  </div>;
}
