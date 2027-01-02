import { groupSources } from './sourceGroups.js';
import MediaImage from '../../MediaImage';

/** The title set on a piece of release artwork, with its counter; `shortened` says the default was cut to fit. */
export function ArtworkTitleField({ id, label, value, limit, shortened, onChange }) {
  return (
    <div>
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={id} className="text-[11px] text-port-text-muted">{label}</label>
        <span className={`shrink-0 text-[10px] font-mono ${value.length > limit ? 'text-port-error' : 'text-port-text-muted'}`}>{value.length}/{limit}</span>
      </div>
      <input id={id} value={value} maxLength={limit} onChange={(e) => onChange(e.target.value)}
        className="w-full bg-port-bg border border-port-border rounded px-1.5 py-1 text-xs min-h-[44px] pointer-fine:sm:min-h-0" />
      {shortened && <p className="text-xs text-port-text-muted">Artwork title shortened to fit; release name unchanged.</p>}
    </div>
  );
}

/** The pictures artwork can be made from, under their headings; tapping one picks it. `wide` is the 16:9 tile. */
export function ArtworkSourceGrid({ sources, chosen, wide, label, disabled, onPick }) {
  return (
    <div className="space-y-2">
      {groupSources(sources).map(({ heading, items }) => (
        <div key={heading} className="space-y-1">
          <p className="text-[11px] text-port-text-muted">{heading}</p>
          <div className={`grid gap-2 ${wide ? 'grid-cols-2 sm:grid-cols-4' : 'grid-cols-3 sm:grid-cols-6'}`}>
            {items.map((s) => {
              const key = `${s.kind}:${s.filename}`;
              return (
                <button key={key} type="button" onClick={() => onPick(s)} disabled={disabled}
                  aria-pressed={chosen === key} aria-label={`${label} ${s.label}`} title={s.label}
                  className={`min-h-[44px] min-w-[44px] rounded overflow-hidden border-2 disabled:opacity-60 ${chosen === key ? 'border-port-accent' : 'border-transparent'}`}>
                  <MediaImage thumbnail src={s.src} alt="" loading="lazy" className={`w-full object-cover ${wide ? 'aspect-video' : 'aspect-square'}`} />
                </button>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}
