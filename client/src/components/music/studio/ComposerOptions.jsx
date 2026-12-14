import { FIELD_CLASS, GHOST_BTN, PRIMARY_BTN } from '../designerStyles';
import { mixGroups } from './scoreLanes';
import { DIMENSIONS, PASSES, isolateLane } from './composer';

export function ComposerOptions({ options, onChange, names, score, loop, disabled }) {
  const change = (updates) => onChange({ ...options, ...updates });
  return (
    <details className="rounded border border-port-border p-2 text-xs">
      <summary className="cursor-pointer text-gray-300">Composer · {options.pass || 'Full song'} · {options.target || 'All lanes'} · {options.locked.length} locked</summary>
      <fieldset disabled={disabled} className="mt-3 min-w-0 space-y-3">
        <div className="flex flex-wrap gap-2">
          <label className="min-w-0 flex-1">Composition pass
            <select className={FIELD_CLASS} value={options.pass} onChange={(event) => change({ pass: event.target.value })}>
              <option value="">Full song</option>
              {Object.keys(PASSES).map((pass) => <option key={pass}>{pass}</option>)}
            </select>
          </label>
          <label className="min-w-0 flex-1">Revision target
            <select className={FIELD_CLASS} value={options.target} onChange={(event) => change({ target: event.target.value })}>
              <option value="">All unlocked lanes</option>
              {names.map((name) => <option key={name} disabled={options.locked.includes(name)}>{name}</option>)}
            </select>
          </label>
        </div>
        {mixGroups(score).map(({ index, name, members }) =>
          <button className={GHOST_BTN + ' max-w-full break-all'} key={index} type="button"
            onClick={() => change({ target: '', locked: names.filter((n) => !members.includes(n)) })}>Lock all except {name}</button>)}
        {!!names.length && <div className="flex flex-wrap items-center gap-1">
          Lock
          {names.map((name) => (
            <button key={name} type="button" className={`${GHOST_BTN} max-w-full break-all aria-pressed:border-port-accent aria-pressed:text-port-accent`}
              disabled={options.target === name} aria-label={`Lock ${name}`} aria-pressed={options.locked.includes(name)}
              onClick={() => change({ locked: options.locked.includes(name) ? options.locked.filter((item) => item !== name) : [...options.locked, name] })}>{name}</button>
          ))}
        </div>}
        {loop && <label className="flex items-center gap-2">
          <input type="checkbox" checked={!!options.scopeLoop} onChange={(event) => change({ scopeLoop: event.target.checked })} />
          Revise only bars {loop[0] + 1}–{loop[1]}
        </label>}
        {DIMENSIONS.map((key) => (
          <label key={key} className="flex flex-wrap items-center gap-2">
            <span className="w-32">{key}</span>
            <input type="range" min="0" max="100" className="min-w-0 flex-1" value={options.values[key] ?? 50}
              onChange={(event) => change({ values: { ...options.values, [key]: Number(event.target.value) } })} />
            <span className="w-10 tabular-nums">{options.values[key] ?? 'Auto'}</span>
          </label>
        ))}
        <button type="button" className={GHOST_BTN} onClick={() => change({ values: {}, pass: '', locked: [], target: '', scopeLoop: false })}>Reset direction</button>
      </fieldset>
    </details>
  );
}

export function Audition({ variation, change, accept, discard, ready, again, writing, original }) {
  const select = (updates) => change({ ...variation, ...updates });
  const selected = variation.alternates[variation.index];
  const choices = variation.original?.tracks.map(({ name }) => name).filter((name) => (
    (!variation.scope.target || variation.scope.target === name) && !variation.scope.locked.includes(name)
      && isolateLane(original, selected, name)
  )) ?? [];
  return (
    <fieldset disabled={writing} className="min-w-0 space-y-2 rounded border border-port-accent/50 p-2">
      <div className="flex flex-wrap items-center gap-2">
        <button className={GHOST_BTN} type="button" aria-pressed={!variation.active} onClick={() => select({ active: false })}>A · Original</button>
        <button className={GHOST_BTN} type="button" aria-pressed={variation.active} onClick={() => select({ active: true })}>B · Variation</button>
        {variation.alternates.length > 1 && (
          <select aria-label="Choose variation" className={FIELD_CLASS} value={variation.index} onChange={(event) => {
            const index = Number(event.target.value);
            select({ index, active: true, code: variation.alternates[index], target: variation.scope.target, only: '' });
          }}>
            {variation.alternates.map((_, i) => <option key={i} value={i}>Variation {i + 1}</option>)}
          </select>
        )}
        {choices.length > 0 && (
          <select aria-label="Changes to audition" className={FIELD_CLASS} value={variation.only || ''} onChange={(event) => {
            const only = event.target.value;
            select({ only, target: only || variation.scope.target, active: true, code: only ? isolateLane(original, selected, only) : selected });
          }}>
            <option value="">All proposed changes</option>
            {choices.map((name) => <option key={name} value={name}>Only {name}</option>)}
          </select>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button className={PRIMARY_BTN} type="button" disabled={!ready || !variation.active} onClick={accept}>Keep variation</button>
        {again && <button className={GHOST_BTN} type="button" onClick={again}>{writing ? 'Writing…' : 'Another variation'}</button>}
        <button className={GHOST_BTN} type="button" onClick={discard}>Discard</button>
        <span className="text-xs text-gray-400" role="status">{ready ? (variation.active ? 'Previewing B' : 'Previewing A') : 'Waiting for a valid score'}</span>
      </div>
    </fieldset>
  );
}
