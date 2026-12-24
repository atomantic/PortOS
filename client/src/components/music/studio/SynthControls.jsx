import { useState } from 'react';
import { SONG_SYNTH_MASTER_CONTROLS, SONG_SYNTH_BUS_CONTROLS as bus, SONG_SYNTH_VOICE_CONTROLS as voice, SONG_SYNTH_PRESETS } from '../../../../../server/lib/songSynth/songSynthLanguage.js';
import { GROUP_CONTROLS, MOD_SOURCES, MOD_TARGETS } from '../../../../../server/lib/songSynth/songSynthPerformance.js';
import { safeReadJsonStorage, safeWriteJsonStorage } from '../../../lib/safeStorage';
import { FIELD_CLASS, GHOST_BTN } from '../designerStyles';
import useSwapFocus from '../../../hooks/useSwapFocus';
import DraftNumber from '../../ui/DraftNumber';
import toast from '../../ui/Toast';
import StudioButton from './StudioButton';

const initial = {
  consonant: 0.075, consonantgain: 1, hardness: 0.6, strike: 0.32, ringtime: 1.4,
  inharmonic: 1, breath: 0.24, bore: 0.5, vocoder: 1, vocattack: 0.006, vocrelease: 0.067,
  lowcross: 180, highcross: 3200, lowwidth: 1, midwidth: 1, highwidth: 1,
  scooptime: 0.16, voweltime: 0.25, predelay: 0.018, fade: 2.6, mod: 0, lowcut: 0, shimmer: 0,
  gain: 1, velocity: 1, pan: 0.5, attack: 0.003, decay: 0.2, sustain: 0.8, release: 0.08,
  morph: 0.5, morphrate: 0.5, damping: 0.18, modrate: 1, lfodelay: 0, modattack: 0.01, moddecay: 0.4, modrelease: 0.1,
  lpf: 20000, lpdecay: 0.2, cutoff2: 20000, pw: 0.5, fmh: 2, vibrate: 5.5, vibdelay: 0.25, keytrack: 0, detune2: 0, width: 1,
  volume: 1, buslpf: 20000, bushpf: 20, delayfeedback: 0.4, delaytime: 0.25, delaytone: 0.45, delayping: 1, phaserrate: 0.35,
  duckrelease: 0.18, gatetime: 0.25, eqfreq: 1000, eqq: 1, eq2freq: 3200, eq2q: 1, threshold: -18, compattack: 0.01, comprelease: 0.15,
};

export const defaultValue = (key, spec) => initial[key] ?? spec.values?.[0] ?? Math.max(0, spec.min);
const grid = 'grid gap-2 grid-cols-[repeat(auto-fit,minmax(min(100%,10rem),1fr))]';
function Parameter({ name, label, spec, stored, own, set, reset }) {
  const { min, max } = spec;
  const value = (spec.values || Number.isFinite(stored)) && stored !== undefined ? stored : defaultValue(label, spec);
  const step = ['cut', 'unison', 'grid', 'root'].includes(label) || max >= 1000 ? 1 : 0.001;
  const swapRef = useSwapFocus(own); // Reset goes away once it is pressed.
  return <div className="min-w-0 rounded border border-port-border bg-port-bg p-2">
    <div className="flex flex-wrap items-center justify-between gap-1">
      <span className={own ? 'text-port-accent' : ''}>{label}</span>
      {own && <button type="button" className="rounded border border-port-border px-1 hover:text-port-accent" aria-label={'Reset ' + name} onClick={reset}>Reset</button>}
    </div>
    {spec.values ? <select ref={swapRef} className={FIELD_CLASS} aria-label={name} value={stored ?? ''} onChange={(e) => set(e.target.value)}>
      <option value="" disabled>Default</option>
      {spec.values.map((v) => <option key={v}>{v}</option>)}
    </select> : <div className="flex items-center gap-1">
      <input ref={swapRef} className="min-w-0 flex-1 accent-port-accent" aria-label={name} type="range" {...{ min, max, value, step }} onChange={(e) => set(Number(e.target.value))} />
      <DraftNumber value={Number(value.toFixed(4))} min={min} max={max} onCommit={set}>
        {(field) => <input className="w-20 max-w-full rounded border border-port-border bg-port-bg p-1 tabular-nums" aria-label={name + ' value'} type="number" step={step} {...field} />}
      </DraftNumber>
    </div>}
  </div>;
}

export function Parameters({ specs, values = {}, inherited = {}, onChange, prefix = '' }) {
  return <div className={grid}>{Object.entries(specs).map(([key, spec]) => (
    <Parameter key={key} name={prefix + key} label={key} spec={spec} stored={values[key] ?? inherited?.[key]} own={values[key] !== undefined}
      set={(next) => onChange({ ...values, [key]: next })}
      reset={() => { const next = { ...values }; delete next[key]; onChange(next); }} />
  ))}</div>;
}

const families = [
  ['Voicing & envelopes', 'attack decay sustain release gain velocity pan glide articulation scoop scooptime vibrato vibrate vibdelay tune velattack velcut velmorph'],
  ['Oscillators & FM', 'osc2 blend interval detune2 sync ring drift unison detune spread sub noise pw fm fmh fmdecay morph morphdepth morphrate damping fmfeedback'],
  ['Filters & resonance', 'ftype lpf lpq hpf keytrack lpenv lpattack lpdecay cutoff2 filter2 resonance2 parallel resonate drive'],
  ['Phonemes', 'onset vowel vowelto voweltime coda consonant consonantgain throat', 'Choose the start and end consonants. Consonant length and vowel transition use seconds.'],
  ['Physical models', 'material strike hardness ringtime inharmonic breath bore', 'Choose modal for struck materials or reed for breath and bore. Strike position, hardness, ring time in seconds and inharmonicity apply at note start.'],
  ['Three-band width and drive', 'lowcross highcross lowwidth midwidth highwidth lowtrim midtrim hightrim lowdrive middrive highdrive bias sag wander', 'Crossovers use Hz and trims use dB. Width 0 folds to mono, 1 keeps stereo. Raise a drive to hear bias, sag and wander.'],
  ['Vocoder', 'vocoder vocattack vocrelease vocair', 'Select a lane to shape this sound. Set its volume to zero to hear only the carrier. Adjust mix, attack and release in seconds, and air.'],
  ['Modulation', 'modrate lfodelay modattack moddecay modsustain modrelease lfofilter lfopitch lfomorph lfoamp envpitch envmorph envfilter'],
  ['Channel & dynamics', 'volume width midgain eqfreq eqgain eqq eq2freq eq2gain eq2q threshold ratio compattack comprelease makeup transient duck duckrelease cut'],
  ['Effects & sends', 'buslpf bushpf busq evolve chorus wow saturate coarse crush phaser phaserrate delay delaytime delaysync delayfeedback delaytone delayping room hall gatedverb gatetime'],
];

const bankKey = 'portos.synth.instruments';
function Presets({ draft, update, note }) {
  const [bank, setBank] = useState(() => safeReadJsonStorage(bankKey, {}));
  const [name, setName] = useState('');
  const save = () => {
    const { sound = note.s, voice: params = {}, routes, table, sample, effects } = draft;
    const next = { ...bank, [name.trim()]: { sound, voice: { ...note.p, ...params }, routes, table, sample, effects } };
    safeWriteJsonStorage(bankKey, next);
    if (JSON.stringify(safeReadJsonStorage(bankKey)) !== JSON.stringify(next)) return toast.error('Could not save the local instrument.');
    setBank(next);
    setName('');
  };
  return <div className="flex flex-wrap gap-2">
    <select aria-label="Load instrument" value="" className={FIELD_CLASS} onChange={(e) => {
      const key = e.target.value;
      const preset = SONG_SYNTH_PRESETS[key];
      update({ table: undefined, sample: undefined, routes: undefined, effects: undefined,
        ...(preset ? { voice: preset.values, sound: preset.sound } : bank[key.slice(1)]) });
    }}>
      <option value="" disabled>Load instrument…</option>
      {Object.keys(bank).map((key) => <option key={'@' + key} value={'@' + key}>Saved · {key}</option>)}
      {Object.keys(SONG_SYNTH_PRESETS).map((key) => <option key={key}>{key}</option>)}
    </select>
    <input aria-label="Instrument name" placeholder="Instrument name" className={FIELD_CLASS + ' min-w-0 flex-1'} value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
    <StudioButton off={!name.trim()} onClick={save}>Save instrument locally</StudioButton>
  </div>;
}

export function VocoderModulator({ score, sourceLane, disabled, onRoute }) {
  const [target, setTarget] = useState('');
  const lanes = score.tracks.filter(({ name }) => name !== sourceLane);
  if (!lanes.length) return <p>Add another lane to carry the vocoder sound.</p>;
  return <div className="flex flex-wrap items-end gap-2">
    <label className="min-w-0">Vocoder carrier
      <select className={FIELD_CLASS + ' max-w-full'} value={target} onChange={(event) => setTarget(event.target.value)}>
        <option value="">Choose a carrier layer</option>
        {lanes.flatMap(({ name, layers }) => layers.map((_, index) => {
          const key = JSON.stringify({ track: name, layer: index });
          return <option key={key} value={key}>{name} · Layer {index + 1}</option>;
        }))}
      </select>
    </label>
    <button type="button" className={GHOST_BTN} disabled={disabled || !target} onClick={() => onRoute(JSON.parse(target))}>
      Use as Vocoder Modulator
    </button>
    <p className="w-full">Applies the sample and mutes this layer in the direct mix. Hold notes on both lanes to hear the vocoder.</p>
  </div>;
}

export function SoundRack({ draft, update, note, layer, score }) {
  const routes = draft.routes ?? [];
  const addRouteRef = useSwapFocus(routes.length);
  const replace = (i, change) => update({ routes: routes.map((r, j) => i === j ? { ...r, ...change } : r) });
  return <div className="space-y-2">
    <Presets draft={draft} update={update} note={note} />
    <p>Accent color marks overrides. Set blend to hear oscillator 2, ratio above 1 for compression and eqgain for bell EQ.</p>
    {families.map(([title, keys, hint]) => {
      const list = keys.split(' ');
      const fx = Object.hasOwn(bus, list[0]);
      const field = fx ? 'effects' : 'voice';
      return <details key={title} className="rounded border border-port-border px-2">
        <summary className="cursor-pointer py-2 font-medium">{title}</summary>
        {hint && <p className="mb-2">{hint}</p>}
        {list[0] === 'vocoder' && <label>Vocoder source<select aria-label="Vocoder source" className={FIELD_CLASS}
          value={draft.vocodeBy === null ? '' : draft.vocodeBy ?? layer.bus.vocodeBy ?? ''}
          onChange={(e) => update({ vocodeBy: e.target.value || null })}>
          <option value="">Off</option>
          {score.tracks.filter((t) => t.name !== draft.track).map((t) => <option key={t.name}>{t.name}</option>)}
        </select></label>}
        <Parameters specs={Object.fromEntries(list.map((key) => [key, (fx ? bus : voice)[key]]))} inherited={fx ? layer.bus : note.p}
          values={draft[field]} onChange={(value) => update({ [field]: value })} />
      </details>;
    })}
    <div className="flex flex-wrap items-center gap-2">
      <label>Echo timing<select className={FIELD_CLASS} value={draft.echo?.unit ?? ''}
        onChange={(e) => update({ echo: e.target.value ? { unit: e.target.value, amount: e.target.value === 'beat' ? 0.75 : 0.1875 } : undefined })}>
        <option value="">Fixed delay time</option><option value="beat">Follow beats</option><option value="bar">Follow bars</option>
      </select></label>
      {draft.echo && <><label>Echo length<input className={FIELD_CLASS} type="number" step="any" min={1 / 64} max={4}
        key={draft.echo.unit} defaultValue={draft.echo.amount} onBlur={(e) => {
          const amount = Math.max(1 / 64, Math.min(4, Number(e.target.value)));
          e.target.value = String(amount);
          update({ echo: { ...draft.echo, amount } });
        }} /></label>
        <span>Overrides delaytime. Raise delay to hear the repeats. Maximum 2 seconds.</span></>}
    </div>
    <label className="block">Duck from<select className={FIELD_CLASS} value={draft.duckBy ?? layer.bus.duckBy ?? ''} onChange={(e) => update({ duckBy: e.target.value })}>
      <option value="">Default kick</option>{score.tracks.map((t) => <option key={t.name}>{t.name}</option>)}
    </select></label>
    <details><summary className="cursor-pointer py-2">Modulation matrix · {routes.length}</summary>
      {routes.map((route, i) => <div key={i} className={grid}>
        {Object.entries({ source: MOD_SOURCES, target: MOD_TARGETS }).map(([key, list]) => <select className={FIELD_CLASS} key={key} aria-label={'Route ' + (i + 1) + ' ' + key}
          value={route[key]} onChange={(e) => replace(i, { [key]: e.target.value })}>{list.map((v) => <option key={v}>{v}</option>)}</select>)}
        <label>Depth {route.amount}<input aria-label={'Route ' + (i + 1) + ' depth'} className="w-full" type="range" min="-1" max="1" step="0.01" value={route.amount} onChange={(e) => replace(i, { amount: Number(e.target.value) })} /></label>
        <button type="button" className={GHOST_BTN} onClick={() => update({ routes: routes.filter((_, j) => j !== i) })}>Remove route</button>
      </div>)}
      <StudioButton ref={addRouteRef} off={routes.length >= 16} onClick={() => update({ routes: [...routes, { source: 'envelope', target: 'filter', amount: 0.5 }] })}>Add route</StudioButton>
    </details>
    <details><summary className="cursor-pointer py-2">Draw oscillator cycle</summary>
      <div className="flex h-28">{(draft.table ?? Array.from({ length: 32 }, (_, i) => Math.sin(i * Math.PI / 16))).map((value, i, table) =>
        <input key={i} aria-label={'Sample ' + (i + 1)} className="min-w-0 flex-1 accent-port-accent" style={{ writingMode: 'vertical-lr', direction: 'rtl' }} type="range" min="-1" max="1" step="0.01"
          value={value} onChange={(e) => update({ sample: undefined, table: table.map((old, j) => i === j ? Number(e.target.value) : old) })} />)}</div>
      <button type="button" className={GHOST_BTN} onClick={() => update({ table: undefined })}>Use built-in oscillator</button>
    </details>
  </div>;
}

export const grooveSpecs = { grid: { min: 1, max: 16 }, quantize: { min: 0, max: 1 }, swing: { min: 0, max: 0.8 },
  human: { min: 0, max: 0.1 }, accent: { min: 0, max: 1 }, crescendo: { min: -1, max: 1 } };

export function MixerRack({ settings, score, draft, update, change, children, groupMotion }) {
  const groups = settings.groups ?? [];
  const group = settings.patches?.find((p) => p.track === draft.track && p.group !== undefined)?.group;
  const roomSpecs = {
    size: { min: 0, max: 1 }, damp: { min: 0, max: 1 }, predelay: { min: 0, max: 0.5 },
    fade: { min: 0.1, max: 12 }, mod: { min: 0, max: 1 }, lowcut: { min: 0, max: 2000 }, shimmer: { min: 0, max: 0.7 },
  };
  const master = settings.master ?? {};
  return <details><summary className="cursor-pointer py-2">Mix groups · spaces · master</summary>
    <Parameters specs={{ intensity: { min: 0, max: 1 } }} values={draft.intensity === undefined ? {} : { intensity: draft.intensity }}
      inherited={score.tracks.find((item) => item.name === draft.track)} onChange={({ intensity }) => update({ intensity })} />
    <label>Route entire lane<select aria-label="Mix group" className={FIELD_CLASS} value={draft.group === null ? '' : draft.group ?? group ?? ''} onChange={(e) => update({ group: e.target.value === '' ? null : Number(e.target.value) })}>
      <option value="">Master</option>{groups.map((g, i) => <option key={i} value={i}>{g.name || 'Group ' + (i + 1)}</option>)}
    </select></label>
    <StudioButton off={groups.length >= 8} onClick={() => change({ groups: [...groups, {}] })}>Add group</StudioButton>
    {groups.map((values, i) => {
      const save = (v) => change({ groups: groups.map((g, j) => i === j ? v : g) });
      return <details key={i}><summary className="cursor-pointer break-all py-2">{values.name || 'Group ' + (i + 1)}</summary>
        <label>Group {i + 1} name<input className={FIELD_CLASS} maxLength={40} value={values.name ?? ''}
          onChange={(e) => save({ ...values, name: e.target.value })} /></label>
        <label className="block">Group {i + 1} duck from<select className={FIELD_CLASS} value={values.duckBy ?? ''} onChange={(e) => {
          const next = { ...values };
          if (e.target.value) next.duckBy = e.target.value;
          else delete next.duckBy;
          save(next);
        }}>
          <option value="">Default kick</option>{score.tracks.map((item) => <option key={item.name} value={item.name}>{item.name}</option>)}
        </select></label>
        {groupMotion(i, values.automation, (automation) => save({ ...values, automation }))}
        <Parameters specs={GROUP_CONTROLS} prefix={'Group ' + (i + 1) + ' '} values={values} onChange={save} />
      </details>;
    })}
    <p>Predelay and fade use seconds. Set fade to override the decay time implied by size.</p>
    {['room', 'hall'].map((key) => <div key={key} className="my-2 capitalize">{key}
      <Parameters specs={roomSpecs} prefix={key + ' '} inherited={{ size: 0.94, damp: 0.3, fade: 0.5 + (settings[key]?.size ?? score[key]?.size ?? 0.94) * 4.2, ...score[key] }} values={settings[key]} onChange={(v) => change({ [key]: v })} />
    </div>)}
    Master
    <label className="block py-2"><input type="checkbox" checked={master.truePeak ?? score.master.truePeak ?? false}
      onChange={(e) => change({ master: { ...master, truePeak: e.target.checked } })} /> True peak limiting · 4× detection</label>
    <Parameters prefix="Master " specs={{ gain: voice.gain, ceiling: { min: -24, max: 0 } }} inherited={score.master} values={master} onChange={(v) => change({ master: v })} />
    <details><summary className="cursor-pointer py-2">Master tone and automation</summary>
      <p>Includes the room and hall returns before compression. Trims use dB. Volume multiplies the master gain.</p>
      <Parameters prefix="Master " specs={SONG_SYNTH_MASTER_CONTROLS} inherited={score.master} values={master} onChange={(v) => change({ master: v })} />
      {children}
    </details>
    <details><summary className="cursor-pointer py-2">Master compressor</summary>
      <Parameters prefix="Master compressor " specs={{ threshold: bus.threshold, ratio: bus.ratio, attack: { min: 0.0005, max: 0.5 }, release: bus.comprelease, knee: { min: 0, max: 24 }, makeup: bus.makeup }}
        inherited={score.master.compressor} values={master.compressor} onChange={(v) => change({ master: { ...master, compressor: Object.keys(v).length ? { ...score.master.compressor, ...v } : undefined } })} />
    </details>
  </details>;
}
