import { useEffect, useMemo, useRef, useState } from 'react';
import Drawer from '../../Drawer.jsx';
import SentPromptPanel from '../../media/SentPromptPanel.jsx';
import GalleryVideoPicker from '../../videoGen/GalleryVideoPicker.jsx';
import FilmGalleryPick from '../links/FilmGalleryPick.jsx';
import useMediaJobProgress from '../../../hooks/useMediaJobProgress.js';
import { generateVideo, previewVideoPrompt } from '../../../services/apiImageVideo.js';
import { copyToClipboard } from '../../../lib/clipboard.js';
import { filmDefaultTake } from '../../../lib/filmScript.js';
import { STUDY_LIMIT, studyExcerpt, studyRequest } from '../../../../../server/lib/film/study/filmSceneStudy.js';
import StudyFrames, { control } from './StudyFrames.jsx';
import { JobStage } from '../../ui/JobProgress.jsx';

const btn = 'port-btn port-btn-secondary text-xs';
const muted = 'text-xs text-port-text-muted';
const wrap = 'flex flex-wrap items-center gap-2';

function rangeFor(shots, index) {
  const row = shots[index];
  if (!row) return [0, 0];
  let start = index;
  let end = index;
  while (start > 0 && shots[start - 1].heading === row.heading && index - start < 63) start--;
  while (end < shots.length - 1 && shots[end + 1].heading === row.heading && end - start < 63) end++;
  return [start, end];
}

function shotReferences(shots) {
  const items = [];
  for (const shot of shots) {
    const filename = filmDefaultTake(shot, { kind: 'still' })?.filename;
    if (filename && !items.some(item => item.filename === filename)) items.push({ filename, role: 'Shot ' + shot.sceneId + ' · cast and setting' });
  }
  return items.slice(0, STUDY_LIMIT);
}

function savedSource(artifact) {
  const find = target => artifact.notes?.find(n => n.target === target && n.version === artifact.version)?.text;
  const file = find('Study clip');
  const jobId = find('Study job');
  if (!file && !jobId) return null;
  const frames = (artifact.notes || []).flatMap(note => {
    if (note.version !== artifact.version || note.target !== 'Study frame') return [];
    const [filename, , ...role] = note.text.split(' · ');
    return /^[\w.-]+\.(png|jpe?g|webp)$/i.test(filename) && role.length ? [{ filename, role: role.join(' · ') }] : [];
  });
  return { file, frames, jobId: file ? null : jobId, id: artifact.id, title: artifact.title, links: artifact.links };
}

export default function FilmSceneStudy({ shots, shotId, draftId, worldStyle, development, moodBoardId, onClose, blocked }) {
  const [range, setRange] = useState(() => rangeFor(shots, Math.max(0, shots.findIndex(s => s.sceneId === shotId))));
  const [start, end] = range;
  const rows = shots.slice(start, end + 1);
  const [scene, setScene] = useState(() => studyExcerpt(rows));
  const [look, setLook] = useState(worldStyle || '');
  const [note, setNote] = useState('');
  const [references, setRefs] = useState(() => shotReferences(rows));
  const [backend, setBackend] = useState('grok');
  const [layout, setLayout] = useState(false);
  const [coverage, setCoverage] = useState('angles');
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [picking, setPicking] = useState(false);
  const [source, setSource] = useState(null);
  const [review, setReview] = useState(false);
  const saved = development.studies.map(savedSource).filter(Boolean);
  const job = useMediaJobProgress(source?.jobId, { kind: 'video' });
  const file = source?.file || job.filename;
  const recorded = useRef(null);
  const links = { draftId, shotIds: rows.map(s => s.sceneId) };
  const title = rows.length ? (rows[0].heading || 'Study') + ' · ' + [rows[0].sceneId, rows.at(-1).sceneId].join('–') : 'New scene';
  const built = useMemo(() => {
    try { return { fields: studyRequest({ scene, look, note, references, backend, coverage, layout }) }; }
    catch (err) { return { problem: err.message }; }
  }, [scene, look, note, references, backend, coverage, layout]);
  const ready = preview?.fields === built.fields && !!preview?.data;
  const running = source?.jobId && !['completed', 'failed', 'canceled'].includes(job.status);
  useEffect(() => {
    if (!source?.jobId || !source.id || !job.filename || job.status !== 'completed' || recorded.current === source.jobId) return;
    recorded.current = source.jobId;
    void development.addNote(source.id, { target: 'Study clip', text: job.filename });
  }, [source, job.filename, job.status, development]);
  function changeRange(a, b) {
    const group = shots.slice(a, b + 1);
    setRange([a, b]);
    setScene(studyExcerpt(group));
    setRefs(shotReferences(group));
    setError('');
  }
  const run = async task => {
    setPending(true);
    setError('');
    try { await task(); }
    catch (err) { setError(err.message); }
    finally { setPending(false); }
  };
  const render = () => run(async () => {
    const { jobId } = await generateVideo(built.fields, { silent: true });
    const text = ['# ' + title, backend, preview.data.sentPrompt].join('\n\n');
    const record = await development.upload(new File([text], 'study.md', { type: 'text/markdown' }), {
      ...links, title: ('Scene study · ' + title).slice(0, 200), kind: 'plan',
      notes: [{ target: 'Study job', text: jobId }],
    });
    setSource({ id: record?.artifact?.id, jobId, links, title });
    setReview(true);
    setPreview(null);
    if (!record) setError('Render queued. Link unavailable. Recover the result from Media History.');
  });
  const open = item => { setError(''); setSource(item); setReview(true); };
  const options = shots.map((s, i) => <option key={s.sceneId} value={i}>{s.sceneId} · {s.heading}</option>);
  return <Drawer title="Scene Study" open onClose={pending ? () => {} : onClose} size="xl" bodyClassName="space-y-4" closeLabel="Close scene study" subtitle="Visual references in Development · the film timing stays unchanged"
    footer={<div className={wrap}>
      <button className={btn} disabled={pending} onClick={() => setReview(!review)}>{review ? 'Back to scene' : 'Review frames'}</button>
      {!review && <><button className={btn} disabled={!built.fields || pending} onClick={() => copyToClipboard(built.fields.prompt)}>Copy direction</button>
        <button className="port-btn port-btn-primary" disabled={!!blocked || !rows.length || !draftId || !built.fields || pending || running || development.busy}
          onClick={ready ? render : () => run(async () => {
            const data = await previewVideoPrompt(built.fields, { silent: true });
            if (built.fields.grokOpening && !data.sentPrompt?.includes('Do not set first_frame')) {
              throw new Error('This server cannot preview a flexible opening. Update the server or pin the first image.');
            }
            setPreview({ fields: built.fields, data });
          })}>
          {pending ? 'Working…' : running ? 'Rendering…' : ready ? (backend === 'grok' ? 'Render on Grok · 15s' : 'Render on Runway · 30s') : 'Preview exact prompt'}
        </button></>}
    </div>}>
    {error && <p role="alert" className="text-port-error">{error}</p>}
    <div className={wrap}>
      <button className={btn} disabled={pending} onClick={() => setPicking(true)}>Choose video from Media History</button>
      {saved.length > 0 && <select disabled={pending} className={control + ' max-w-sm'} aria-label="Saved studies" value={source?.id || ''} onChange={e => open(saved.find(s => s.id === e.target.value) || null)}>
        <option value="">Open a saved study…</option>
        {saved.map(s => <option key={s.id} value={s.id}>{s.title}</option>)}
      </select>}
      <GalleryVideoPicker open={picking} onClose={() => setPicking(false)} allowUpload uploadToGallery
        onSelect={item => { setPicking(false); open({ file: item.filename, title, links }); }} />
    </div>
    {source?.jobId && <p className={muted}><JobStage icon={null} label={`${job.error || job.statusMsg || job.status} · ${source.jobId}`} /></p>}
    {review && source?.frames?.length > 0 && <button className={btn} onClick={() => { setRefs(source.frames); setReview(false); }}>
      Use saved frames as references ({source.frames.length})
    </button>}
    {review && !file && <p className={muted}>Choose a saved study or gallery clip. A new render will appear here when ready.</p>}
    {file && <div hidden={!review}><StudyFrames key={file} filename={file} links={source.links} title={source.title.replace(/^Scene study · /, '')}
      development={development} onUse={frames => { setRefs(frames); setReview(false); }} /></div>}
    {!review && <>
      <fieldset className="grid min-w-0 gap-4 md:grid-cols-2" disabled={pending}>
        <div className="min-w-0 space-y-2">
          <div className="grid grid-cols-2 gap-2">
            <label className="min-w-0">First shot<select className={control} value={start} onChange={e => changeRange(Number(e.target.value), rangeFor(shots, Number(e.target.value))[1])}>{options}</select></label>
            <label className="min-w-0">Last shot<select className={control} value={end} onChange={e => changeRange(start, Number(e.target.value))}>{options.slice(start, start + 64)}</select></label>
          </div>
          <p className={muted}>Changing the range reloads its script and stills. Edit this excerpt freely for a new version.</p>
          <label className="block">Scene<textarea className={control} value={scene} rows={8} onChange={e => setScene(e.target.value)} /></label>
          <label className="block">Look and light<textarea className={control} value={look} rows={3} onChange={e => setLook(e.target.value)} /></label>
          <label className="block">Director’s notes<textarea className={control} rows={3} value={note} onChange={e => setNote(e.target.value)} /></label>
        </div>
        <div className="min-w-0 space-y-2">
          <label className="block">Renderer<select className={control} value={backend} onChange={e => setBackend(e.target.value)}>
            <option value="grok">Grok · 15 seconds</option><option value="runway">Runway · Seedance 2.5 · 30 seconds · 480p</option>
          </select></label>
          <label className="block">Editing<select className={control} value={coverage} onChange={e => setCoverage(e.target.value)}>
            <option value="angles">Rapid cuts · explore angles</option><option value="story">Story order · hold reactions</option>
            <option value="timed">Timed cuts · use time marks in the scene</option>
          </select></label>
          <div className={wrap}><strong>References · {references.length}/{STUDY_LIMIT}</strong>
            {references.length < STUDY_LIMIT && <FilmGalleryPick moodBoardId={moodBoardId} onPick={filename => setRefs(old =>
              old.some(r => r.filename === filename) ? old : [...old, { filename, role: 'Visual style' }])} />}
          </div>
          {backend === 'grok' && references.length > 1 && <label className={wrap}>
            <input type="checkbox" checked={layout} onChange={e => setLayout(e.target.checked)} />
            Use first image as a layout guide only
          </label>}
          <p className={muted}>{backend === 'grok' ? (layout && references.length > 1
            ? 'The opening can vary. Up to seven images guide the composition and cast.'
            : 'With references, Grok opens on the first image. Other images guide the named details.')
            : 'With two or more images, Seedance treats all as references.'}</p>
          {(references.length === 1 || (references.length > 1 && backend === 'grok' && !layout)) &&
            <details className="space-y-2">
              <summary className="cursor-pointer text-xs">Inspect opening frame</summary>
              <img alt="Pinned opening frame" className="max-h-72 w-full rounded object-contain" src={'/data/images/' + encodeURIComponent(references[0].filename)} />
              <p className={muted}>Trace the subject’s path to the destination. Check that the camera can follow. If something blocks the way, choose a different opening frame.</p>
            </details>}
          {references.map(({ filename, role }, i) => <div key={filename} className="flex min-w-0 items-center gap-2">
            <img alt={'Reference ' + (i + 1)} className="w-20 rounded" src={'/data/images/' + encodeURIComponent(filename)} />
            <div className="min-w-0 flex-1"><input className={control} aria-label={'Reference role ' + (i + 1)} value={role} maxLength={180}
              onChange={e => setRefs(references.map((r, j) => i === j ? { ...r, role: e.target.value } : r))} />
              <div className={wrap}>
                {i > 0 && <button type="button" className={btn} onClick={() => setRefs([references[i], ...references.filter((_, j) => i !== j)])}>Make first</button>}
                <button type="button" className={btn} onClick={() => setRefs(references.filter((_, j) => i !== j))}>Remove</button>
              </div>
            </div>
          </div>)}
        </div>
      </fieldset>
      {(!rows.length || built.problem || blocked || !draftId) && <p role="alert" className="text-port-warning">{!rows.length ? 'Add a saved shot before starting a scene study.' : built.problem || 'Save the draft before rendering.'}</p>}
      {ready && <SentPromptPanel prompt={built.fields.prompt} sentPrompt={preview.data.sentPrompt} additions={preview.data.promptAdditions} alwaysShowFull initiallyExpanded />}
    </>}
  </Drawer>;
}
