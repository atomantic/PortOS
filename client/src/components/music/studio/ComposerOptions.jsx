import { FIELD_CLASS, GHOST_BTN } from '../designerStyles';
import { mixGroups } from './scoreLanes';
import { DIMENSIONS, PASSES } from './composer';

export function ComposerOptions({ options, onChange, names, score, loop, disabled }) {
  const change = (updates) => onChange({ ...options, ...updates });
  return (
    <details className="rounded border border-port-border p-2 text-xs">
      <summary className="cursor-pointer text-port-text">Composer · {options.pass || 'Full song'} · {options.target || 'All tracks'} · {options.locked.length} locked</summary>
      <fieldset disabled={disabled} className="mt-3 min-w-0 space-y-3">
        <div className="flex flex-wrap gap-2">
          <label className="min-w-40 flex-1">Composition pass
            <select className={FIELD_CLASS} value={options.pass} onChange={(event) => change({ pass: event.target.value })}>
              <option value="">Full song</option>
              {Object.keys(PASSES).map((pass) => <option key={pass}>{pass}</option>)}
            </select>
          </label>
          <label className="min-w-40 flex-1">Revision target
            <select className={FIELD_CLASS} value={options.target} onChange={(event) => change({ target: event.target.value })}>
              <option value="">All unlocked tracks</option>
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
        {loop ? <label className="flex items-center gap-2">
          <input type="checkbox" checked={!!options.scopeLoop} onChange={(event) => change({ scopeLoop: event.target.checked })} />
          Revise only {loop[1] - loop[0] === 1 ? `bar ${loop[1]}` : `bars ${loop[0] + 1}–${loop[1]}`}
        </label> : <p className="text-port-text-muted">To revise one section, set a loop over its bars on the timeline.</p>}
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
