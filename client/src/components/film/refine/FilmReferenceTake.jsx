/**
 * Film "Borrow its motion" (#25205): a saved rehearsal clip guides the movement and chosen stills guide identity, sent
 * together through Runway Creative. The models, limits and quote come from the connected workspace. Nothing is
 * uploaded or charged until the operator submits the exact request the preview showed.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import { formatCount } from '../../../lib/formatters.js';
import { useSingleFlight } from '../../../hooks/useSingleFlight.js';
import {
  actOnFilmReferenceRun, getFilmReferenceOptions, listFilmReferenceModels, previewFilmReferenceTake, submitFilmReferenceTake, submitFilmShotTest,
} from '../../../services/apiFilm.js';
import GalleryImagePicker from '../../imageGen/GalleryImagePicker.jsx';
import HouseRulesToggle, { withoutHouseRules } from '../../media/HouseRulesToggle.jsx';
import SentPromptPanel from '../../media/SentPromptPanel.jsx';
import MediaImage from '../../MediaImage.jsx';
import LimitedTextarea from '../../ui/LimitedTextarea.jsx';
import FormAlert from '../../ui/FormAlert.jsx';
import toast from '../../ui/Toast';
import FilmReferenceFrames from './FilmReferenceFrames.jsx';

const field = 'min-h-11 w-full rounded border border-port-border bg-port-bg px-3 py-2 text-port-text';
const silent = { silent: true };
const ROLES = [['cast', 'Cast'], ['set', 'Set'], ['still', 'Shot still'], ['continuity', 'Continuity']];
const STATUS = {
  uploading: 'Uploading', submitting: 'Submitting', running: 'Runway is working on this', imported: 'Saved to Media History', filed: 'Added to this shot',
  failed: 'Not generated', unknown: 'Unconfirmed',
};
const CHECKABLE = new Set(['running', 'imported']);
// A filed take keeps its entry: it records what the take was made from.
const DISMISSIBLE = new Set(['failed', 'unknown', 'imported']);
const credits = (count) => `${formatCount(count, { fallback: '0' })} workspace credits`;

/** The settings a model offers for this shot: its shortest length that covers the shot, and the film's own shape. */
function defaultSettings(model, seconds, aspect) {
  return {
    duration: model.durations.find((length) => length >= seconds) ?? model.durations.at(-1) ?? null,
    ratio: model.ratios.includes(aspect) ? aspect : model.ratios[0] ?? null, resolution: null, audio: false,
  };
}

function Choice({ label, value, options, onChange, disabled }) {
  const id = useId();
  return (
    <label htmlFor={id} className="block space-y-1">
      <span className="font-medium">{label}</span>
      <select id={id} className={field} value={value ?? ''} disabled={disabled} onChange={(event) => onChange(event.target.value)}>
        {options.map(([key, text]) => <option key={key} value={key}>{text}</option>)}
      </select>
    </label>
  );
}

function Guides({ guides, images, max, onChange, disabled }) {
  const fieldId = useId();
  const [picking, setPicking] = useState(false);
  const known = new Map(guides.map((guide) => [guide.filename, guide]));
  const added = images.filter((item) => !known.has(item.filename));
  const has = (filename) => images.some((item) => item.filename === filename);
  const toggle = (filename) => onChange(has(filename) ? images.filter((item) => item.filename !== filename) : [...images, { filename }]);
  const edit = (filename, patch) => onChange(images.map((item) => (item.filename === filename ? { ...item, ...patch } : item)));
  return (
    <fieldset className="space-y-2">
      <legend className="font-medium">Identity stills ({images.length}{max ? `/${max}` : ''})</legend>
      <p className="text-xs text-port-text-muted">Choose photographs or approved stills. The rehearsal’s stand-ins are never used for faces, wardrobe or surfaces.</p>
      {ROLES.map(([role, label]) => {
        const listed = guides.filter((guide) => guide.role === role);
        return listed.length > 0 && (
          <div key={role}>
            <p className="text-xs font-medium">{label}</p>
            {listed.map((guide) => {
              const id = `${fieldId}-${guides.indexOf(guide)}`;
              return (
                <label key={guide.filename} htmlFor={id} className="flex min-h-11 items-center gap-2">
                  <input id={id} type="checkbox" checked={has(guide.filename)} disabled={disabled || Boolean(guide.blocked)} onChange={() => toggle(guide.filename)} />
                  {guide.url && <MediaImage src={guide.url} alt="" className="h-10 w-10 shrink-0 rounded object-cover" />}
                  <span className="min-w-0 break-words">{guide.name}{guide.detail ? ` · ${guide.detail}` : ''}{guide.inShot ? '' : ' (not in this shot)'}
                    {guide.blocked && <span className="block text-xs text-port-warning">{guide.blocked}</span>}</span>
                </label>
              );
            })}
          </div>
        );
      })}
      {added.map((item, index) => (
        <div key={item.filename} className="flex flex-wrap items-end gap-2">
          <MediaImage src={`/data/images/${encodeURIComponent(item.filename)}`} alt="" className="h-10 w-10 shrink-0 rounded object-cover" />
          <label htmlFor={`${fieldId}-role-${index}`} className="space-y-1 text-xs"><span className="block">Role</span>
            <select id={`${fieldId}-role-${index}`} className={field} value={item.role} disabled={disabled} onChange={(event) => edit(item.filename, { role: event.target.value })}>
              {ROLES.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
            </select></label>
          <label htmlFor={`${fieldId}-name-${index}`} className="min-w-32 flex-1 space-y-1 text-xs"><span className="block">Who or what it shows</span>
            <input id={`${fieldId}-name-${index}`} className={field} value={item.name} maxLength={120} disabled={disabled} onChange={(event) => edit(item.filename, { name: event.target.value })} /></label>
          <button type="button" className="port-btn port-btn-secondary" disabled={disabled} onClick={() => toggle(item.filename)}>Remove</button>
        </div>
      ))}
      <button type="button" className="port-btn port-btn-secondary" disabled={disabled} onClick={() => setPicking(true)}>Add a gallery still</button>
      {max > 0 && images.length > max && <p role="status" className="text-port-warning">This model takes {max} images. Remove {images.length - max}.</p>}
      <GalleryImagePicker open={picking} onClose={() => setPicking(false)} excluded={images.map((item) => item.filename)}
        onSelect={({ filename }) => { if (!has(filename)) onChange([...images, known.has(filename) ? { filename } : { filename, role: 'cast', name: '' }]); }} />
    </fieldset>
  );
}

function Preview({ preview }) {
  const { settings } = preview;
  return (
    <section aria-label="Request preview" className="space-y-2 rounded border border-port-border p-3">
      <h3 className="font-medium">What will be sent</h3>
      <ul className="list-disc space-y-1 pl-5 text-xs">
        <li>Motion: {preview.source.label} ({preview.source.durationSec} s). Used for blocking only.</li>
        {preview.attachments.filter((item) => item.kind === 'image').map((item) => <li key={item.filename}>{item.name}: {item.label} ({item.role})</li>)}
        <li>{preview.backend.label}, {settings.duration} s{settings.ratio ? `, ${settings.ratio}` : ''}{settings.resolution ? `, ${settings.resolution}` : ''}, {settings.audio ? 'with generated sound' : 'no sound'}</li>
        <li>{preview.cost.credits === null ? 'No quote.' : `${credits(preview.cost.credits)}.`} {preview.cost.basis}</li>
      </ul>
      {preview.facts.length > 0 && <div className="text-xs"><p className="font-medium">Continuity facts in effect</p><ul className="list-disc pl-5">{preview.facts.map((fact) => <li key={fact.id}>{fact.label}: {fact.text}</li>)}</ul></div>}
      {preview.omissions.length > 0 && <div className="text-xs text-port-warning"><p className="font-medium">Not included</p><ul className="list-disc pl-5">{preview.omissions.map((item) => <li key={item.reason}>{item.reason}</li>)}</ul></div>}
      <div className="text-xs"><SentPromptPanel prompt={preview.prompt} sentPrompt={preview.effectivePrompt} additions={withoutHouseRules(preview.promptAdditions)} initiallyExpanded alwaysShowFull /></div>
    </section>
  );
}

function Runs({ runs, busy, onAct }) {
  if (!runs.length) return null;
  return (
    <section aria-label="Runway takes for this shot" className="space-y-2">
      <h3 className="font-medium">Runway takes for this shot</h3>
      <ul className="space-y-2">
        {runs.toReversed().map((run) => (
            <li key={run.id} className="flex flex-wrap items-center gap-2 rounded border border-port-border p-2 text-xs">
              <span className="min-w-0 flex-1">{STATUS[run.status]} · {run.model} · quoted {credits(run.credits)}
                {run.message && <span className="block text-port-warning">{run.message}</span>}</span>
              {CHECKABLE.has(run.status) && <button type="button" className="port-btn port-btn-secondary" disabled={busy} onClick={() => onAct(run, 'check')}>Check</button>}
              {DISMISSIBLE.has(run.status) && <button type="button" className="port-btn port-btn-secondary" disabled={busy} onClick={() => onAct(run, 'dismiss')}>Dismiss</button>}
            </li>
        ))}
      </ul>
    </section>
  );
}

function ReferenceForm({ workId, shotId, initialSource, data, cut, onRuns, onFiled }) {
  const fieldId = useId();
  const [source, setSource] = useState(initialSource);
  const [images, setImages] = useState([]);
  const [prompt, setPrompt] = useState(data.suggestedPrompt);
  const [live, setLive] = useState(null);
  const [modelId, setModelId] = useState('');
  const [settings, setSettings] = useState({});
  const [asTest, setAsTest] = useState(false);
  const [condition, setCondition] = useState('');
  const [preview, setPreview] = useState(null);
  const [rulesOn, setRulesOn] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(null);
  const model = live?.models.find((item) => item.id === modelId);
  const durations = (settings.resolution ? model?.resolutions.find((item) => item.value === settings.resolution)?.durations : model?.durations) ?? [];
  const blockedTake = data.motionTakes.find((take) => take.filename === source)?.blocked;
  const reference = {
    source, model: modelId, prompt, duration: settings.duration, audio: settings.audio === true, images: images.map((item) => (item.name === undefined ? item : { ...item, name: item.name.trim() })),
    ...(settings.ratio ? { ratio: settings.ratio } : {}), ...(settings.resolution ? { resolution: settings.resolution } : {}),
    ...(rulesOn ? {} : { houseRules: false }),
  };
  const key = JSON.stringify([reference, data.draft]);
  const current = preview?.key === key ? preview.result : null;
  const invalid = !model || Boolean(blockedTake) || !prompt.trim() || prompt.length > model.promptLimit || !durations.includes(settings.duration)
    || images.length < model.images.min || images.length > model.images.max || images.some((item) => item.name !== undefined && !item.name.trim());
  const canSubmit = Boolean(current) && !current.blockers.length && !invalid && !pending && (!asTest || (condition.trim() && condition.length <= 400));

  const run = useSingleFlight(async (action) => {
    setPending(true);
    setError(null);
    try { await action(); } catch (err) { setError(err.message || 'Could not reach the server.'); } finally { setPending(false); }
  });
  const chooseModel = (item) => { setModelId(item?.id ?? ''); setSettings(item ? defaultSettings(item, data.seconds, data.frameAspect) : {}); };
  const loadModels = () => run(async () => {
    const result = await listFilmReferenceModels(workId, shotId, silent);
    setLive(result);
    chooseModel(result.models.find((item) => item.id === modelId) ?? result.models[0]);
  });
  const runPreview = () => run(async () => setPreview({ key, result: await previewFilmReferenceTake(workId, shotId, { ...data.draft, ...reference }, silent) }));
  const submit = (event) => {
    event.preventDefault();
    if (!canSubmit) return;
    run(async () => {
      const approved = { ...reference, expectedRevision: current.revision, expectedCredits: current.cost.credits };
      const sent = asTest
        ? await submitFilmShotTest(workId, { ...data.draft, shotId, condition: condition.trim(), rerun: true, reference: approved }, silent)
        : await submitFilmReferenceTake(workId, shotId, { ...data.draft, ...approved }, silent);
      onRuns([...data.runs, sent.run]);
      setPreview(null);
      setRulesOn(true);
      toast.success('Sent to Runway. Check it here when it is ready.');
    });
  };
  const act = (item, action) => run(async () => {
    const next = await actOnFilmReferenceRun(workId, shotId, item.id, action, silent);
    onRuns(action === 'dismiss' ? data.runs.filter((entry) => entry.id !== item.id) : data.runs.map((entry) => (entry.id === item.id ? next : entry)));
    if (next.status === 'filed') { toast.success('The clip is now a take on this shot.'); onFiled(); }
    else if (next.status === 'running') toast.success('Runway is still working on this clip.');
  });
  const set = (name, value) => setSettings((previous) => ({ ...previous, [name]: value }));

  return (
    <form onSubmit={submit} aria-describedby={error ? `${fieldId}-error` : undefined} className="space-y-4 text-sm">
      <p className="text-port-text-muted">This makes a new performance that follows the rehearsal’s blocking. It does not edit the rehearsal. The result joins this shot as a new take; the chosen take, picture and sound stay as they are.</p>
      <Choice label="Motion from" value={source} disabled={pending} onChange={setSource} options={data.motionTakes.map((take) => [take.filename, take.label])} />
      {blockedTake && <p role="status" className="text-port-warning">{blockedTake}</p>}
      <video key={source} controls playsInline preload="metadata" aria-label="Motion clip" src={`/data/videos/${encodeURIComponent(source)}`} className="max-h-56 w-full rounded bg-black" />
      {data.connected ? (
        <div className="space-y-2">
          <button type="button" className="port-btn port-btn-secondary" disabled={pending} onClick={loadModels}>{live ? 'Refresh Runway models' : 'Show Runway models'}</button>
          {live && live.status !== 'ready' && <p role="status" className="text-port-warning">Runway could not confirm which models this workspace can use. Try again shortly.</p>}
          {live?.status === 'ready' && !live.models.length && <p role="status" className="text-port-warning">No model in this workspace can take and quote a motion clip with images.</p>}
          {live?.models.length > 0 && <Choice label="Model" value={modelId} disabled={pending} options={live.models.map((item) => [item.id, item.label])} onChange={(id) => chooseModel(live.models.find((item) => item.id === id))} />}
          {live?.unavailable.length > 0 && <details className="text-xs text-port-text-muted"><summary>Models not offered ({live.unavailable.length})</summary><ul className="list-disc pl-5">{live.unavailable.map((item) => <li key={item.id}>{item.label}: {item.reason}</li>)}</ul></details>}
        </div>
      ) : <p className="text-port-warning">Connect your Runway workspace in <Link to="/media/runway" className="text-port-accent hover:underline">Runway Creative</Link>, then reopen this panel.</p>}
      {model && (
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(9rem,100%),1fr))] gap-3">
          {model.resolutions.length > 0 && <Choice label="Resolution" value={settings.resolution} disabled={pending} options={[['', 'Model default'], ...model.resolutions.map((item) => [item.value, item.value])]} onChange={(value) => set('resolution', value || null)} />}
          <Choice label="Length" value={durations.includes(settings.duration) ? settings.duration : ''} disabled={pending} onChange={(value) => set('duration', Number(value))}
            options={[...(durations.includes(settings.duration) ? [] : [['', 'Choose a length']]), ...durations.map((length) => [length, `${length} s`])]} />
          {model.ratios.length > 0 && <Choice label="Shape" value={settings.ratio} disabled={pending} options={model.ratios.map((ratio) => [ratio, ratio])} onChange={(value) => set('ratio', value)} />}
        </div>
      )}
      {model && settings.duration < data.seconds && <p role="status" className="text-port-warning">This shot is {data.seconds} s. A {settings.duration} s clip will not cover it.</p>}
      {model?.audio && <label htmlFor={`${fieldId}-audio`} className="flex min-h-11 items-center gap-2"><input id={`${fieldId}-audio`} type="checkbox" checked={settings.audio} disabled={pending} onChange={(event) => set('audio', event.target.checked)} />Generate sound with the clip</label>}
      <Guides guides={data.guides} images={images} max={model?.images.max} onChange={setImages} disabled={pending} />
      <label htmlFor={`${fieldId}-prompt`} className="block space-y-1">
        <span className="font-medium">Prompt</span>
        <LimitedTextarea id={`${fieldId}-prompt`} className={field} rows={5} value={prompt} limit={model?.promptLimit ?? 8000} disabled={pending} onChange={(event) => setPrompt(event.target.value)} />
        <span className="block text-xs text-port-text-muted">PortOS adds what each reference is for, your house rules and the continuity facts in effect. The preview shows the full text.</span>
      </label>
      <label htmlFor={`${fieldId}-test`} className="flex min-h-11 items-center gap-2"><input id={`${fieldId}-test`} type="checkbox" checked={asTest} disabled={pending} onChange={(event) => setAsTest(event.target.checked)} />Record this as a shot test</label>
      {asTest && (
        <label htmlFor={`${fieldId}-condition`} className="block space-y-1"><span className="font-medium">What must be visible</span>
          <LimitedTextarea id={`${fieldId}-condition`} className={field} rows={2} value={condition} limit={400} disabled={pending} onChange={(event) => setCondition(event.target.value)} />
          <span className="block text-xs text-port-text-muted">Record the result under Test this shot first. It goes out of date if any input here changes.</span></label>
      )}
      {current && <Preview preview={current} />}
      <HouseRulesToggle on={rulesOn} onChange={setRulesOn} additions={current?.promptAdditions ?? null} refused={Boolean(error)} disabled={pending} />
      {current?.blockers.map((item) => <p key={item.code} role="status" className="text-port-warning">{item.message}</p>)}
      <FormAlert id={`${fieldId}-error`} as="p" className="text-port-error">{error}</FormAlert>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="port-btn port-btn-secondary" disabled={invalid || pending} onClick={runPreview}>{preview && !current ? 'Preview again' : 'Preview request'}</button>
        <button type="submit" className="port-btn port-btn-primary" disabled={!canSubmit}>{pending ? 'Working…' : current && current.cost.credits !== null ? `Upload and generate for ${credits(current.cost.credits)}` : 'Upload and generate'}</button>
      </div>
      <Runs runs={data.runs} busy={pending} onAct={act} />
      <FilmReferenceFrames source={source} clips={data.motionTakes} runs={data.runs} length={data.seconds} cut={cut} guides={data.guides} />
    </form>
  );
}

/** `cut` is `{ shotId, previous, next, settings }`: the adjoining shots and each shot's saved finishing. */
export default function FilmReferenceTake({ workId, shotId, source, cut }) {
  const [state, setState] = useState({ data: null, error: null });
  const [reload, setReload] = useState(0);
  const loaded = useRef(false);
  useEffect(() => {
    let active = true;
    getFilmReferenceOptions(workId, shotId, source, silent).then(
      (data) => { if (active) { loaded.current = true; setState({ data, error: null }); } },
      // A failed refresh keeps the form; only the first read has nothing to show.
      (err) => { if (active) setState((previous) => ({ data: loaded.current ? previous.data : null, error: err.message || 'Could not load this clip.' })); },
    );
    return () => { active = false; };
  }, [workId, shotId, source, reload]);
  const again = () => setReload((value) => value + 1);
  return (
    <>
      {state.error && <div className="space-y-2"><p role="alert" className="text-port-error">{state.error}</p><button type="button" className="port-btn port-btn-secondary" onClick={again}>Retry</button></div>}
      {!state.data && !state.error && <p role="status" className="text-port-text-muted">Loading takes and guides…</p>}
      {state.data && <ReferenceForm workId={workId} shotId={shotId} initialSource={source} data={state.data} cut={cut}
        onRuns={(runs) => setState((previous) => ({ ...previous, data: { ...previous.data, runs } }))} onFiled={again} />}
    </>
  );
}
