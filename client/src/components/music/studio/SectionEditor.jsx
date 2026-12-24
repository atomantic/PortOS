import { useLayoutEffect, useRef, useState } from 'react';
import { readStudio, writeStudio } from '../../../../../server/lib/songSynth/songSynthStudio.js';
import { SONG_SYNTH_LIMITS } from '../../../../../server/lib/songSynth/songSynthLanguage.js';
import { arrangeScore } from '../../../../../server/lib/songSynth/songSynthArrangement.js';
import { FIELD_CLASS, GHOST_BTN, PRIMARY_BTN } from '../designerStyles';
import StudioButton from './StudioButton';
import useStudioSource from './useStudioSource';

const fields = [
  ['from', 'First bar', 1], ['to', 'Last bar', 1],
  ['bpm', 'BPM', 30, 300], ['endBpm', 'End BPM', 30, 300], ['beats', 'Beats', 1, 16],
  ['transpose', 'Transpose', -36, 36], ['dynamics', 'Dynamics', 0, 2],
];

// A section keeps its own row and fields while it moves. The id stays out of the song.
let lastId = 0;
const row = (section) => ({ ...section, id: ++lastId });
const plain = ({ id: _, ...section }) => section;

export default function SectionEditor({ source, original, score, loop, onChange, disabled, blocked = false }) {
  const data = readStudio(source);
  const create = (from, to, name) => ({ name, from, to, bpm: original.bpm, endBpm: original.bpm, beats: original.beats });
  const stored = () => (data.sections ?? [create(0, original.bars, 'Theme')]).map(row);
  const [sections, setSections] = useState(stored);
  const setWritten = useStudioSource(source, (own) => { if (!own) setSections(stored()); });
  const [error, setError] = useState('');
  const names = useRef({});
  const focusNext = useRef(null);
  useLayoutEffect(() => {
    // Moving a row in the page takes the focus from its button.
    focusNext.current?.focus();
    focusNext.current = null;
  });
  const set = (index, changes) => setSections(sections.map((item, i) => i === index ? { ...item, ...changes } : item));
  const insert = (index, item) => setSections([...sections.slice(0, index), row(item), ...sections.slice(index)]);
  // Enter, Space and assistive technology send detail 0. After a pointer press Space belongs to playback.
  const move = (event, index, offset) => {
    if (event.detail === 0) focusNext.current = event.currentTarget;
    const next = [...sections];
    const [item] = next.splice(index, 1);
    next.splice(index + offset, 0, item);
    setSections(next);
  };
  const remove = (event, index) => {
    if (event.detail === 0) focusNext.current = names.current[(sections[index + 1] ?? sections[index - 1]).id];
    setSections(sections.filter((_, i) => i !== index));
  };
  const apply = (next) => {
    try {
      if (next) {
        arrangeScore(original, next);
        data.sections = next;
      } else delete data.sections;
      setError('');
      const written = writeStudio(source, data);
      if (next) setWritten(written);
      onChange(written);
    } catch (err) {
      setError(err.message);
    }
  };
  return (
    <details className="rounded border border-port-border p-2 text-xs">
      <summary className="cursor-pointer">Sections · {score.bars} bars · tempo and meter</summary>
      <fieldset disabled={disabled} className="mt-2 min-w-0 space-y-2">
        <p>Use source bars 1–{original.bars}. Each section plays its note starts, stretches the pattern to the new meter and changes tempo once per bar.</p>
        {sections.map((section, index) => (
          <div key={section.id} role="group" aria-label={`Section ${index + 1}: ${section.name}`} className="space-y-2 border-t border-port-border pt-2">
            <div className="flex flex-wrap gap-1">
              <input ref={(node) => { names.current[section.id] = node; }} className={`${FIELD_CLASS} min-w-32 flex-1`} maxLength={64} aria-label={`Section ${index + 1} name`} value={section.name}
                onChange={(e) => set(index, { name: e.target.value })} />
              <StudioButton off={!index} onClick={(event) => move(event, index, -1)}>Earlier</StudioButton>
              <StudioButton off={index === sections.length - 1} onClick={(event) => move(event, index, 1)}>Later</StudioButton>
              <StudioButton off={sections.length >= 256} onClick={() => insert(index + 1, section)}>Duplicate</StudioButton>
              <StudioButton off={sections.length === 1} onClick={(event) => remove(event, index)}>Remove</StudioButton>
            </div>
            <div className="grid grid-cols-2 gap-1 @lg:grid-cols-5">
              {fields.map(([key, label, min, max]) => (
                <label key={key} className="min-w-0">{label}
                  <input className={FIELD_CLASS} type="number" step={key === 'dynamics' ? 0.05 : 1} min={min} max={key === 'from' || key === 'to' ? original.bars : max}
                    value={key === 'from' ? section.from + 1 : section[key] ?? (key === 'dynamics' ? 1 : key === 'transpose' ? 0 : original[key === 'endBpm' ? 'bpm' : key])}
                    onChange={(e) => set(index, { [key]: Number(e.target.value) - (key === 'from' ? 1 : 0) })} />
                </label>
              ))}
            </div>
          </div>
        ))}
        <div className="flex flex-wrap gap-2">
          {!score.sections && loop && <button className={GHOST_BTN} type="button" onClick={() => insert(sections.length, create(...loop, 'Reprise'))}>Append selected loop</button>}
          <StudioButton primary off={blocked} onClick={() => apply(sections.map(plain))}>Apply arrangement</StudioButton>
          <StudioButton off={blocked || !data.sections} onClick={() => apply(null)}>Restore source order</StudioButton>
        </div>
        {error && <p role="alert">{error}</p>}
      </fieldset>
    </details>
  );
}

export function BlankScore({ disabled, onLoad }) {
  const [config, setConfig] = useState({ title: '', bpm: 120, bars: 16, beats: 4, seed: 1 });
  const [lane, setLane] = useState('Keys');
  const create = (event) => {
    event.preventDefault();
    const code = 'export default song(' + JSON.stringify(config) + ', { [' + JSON.stringify(lane.trim()) + ']: note("~") });';
    onLoad({ language: 'synth', title: config.title, code });
  };
  return <details className="rounded border border-port-border p-2 text-xs">
    <summary className="cursor-pointer">Start a blank score</summary>
    <form onSubmit={create}>
      <fieldset disabled={disabled} className="mt-2 grid min-w-0 grid-cols-2 gap-2 @lg:grid-cols-3">
        <label>Title<input value={config.title} maxLength={160} className={FIELD_CLASS} onChange={(e) => setConfig({ ...config, title: e.target.value })} /></label>
        <label>First lane<input value={lane} maxLength={60} className={FIELD_CLASS} onChange={(e) => setLane(e.target.value)} /></label>
        {[['bpm', 'Tempo', 30, 300], ['bars', 'Bars', 1, SONG_SYNTH_LIMITS.bars], ['beats', 'Beats per bar', 1, 16], ['seed', 'Seed', 0, 2147483647]].map(([key, label, min, max]) =>
          <label key={key}>{label}<input type="number" required min={min} max={max} value={config[key]} className={FIELD_CLASS} onChange={(e) => setConfig({ ...config, [key]: Number(e.target.value) })} /></label>)}
        <button className={PRIMARY_BTN} disabled={!lane.trim()} type="submit">Create blank score</button>
      </fieldset>
    </form>
  </details>;
}
