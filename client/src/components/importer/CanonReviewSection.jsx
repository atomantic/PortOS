import EntryCard from '../universe/EntryCard';
import { previewCanonFragments } from '../../lib/canonPrompt';

export default function CanonReviewSection({ title, kind, entries, selectedIdxs, onToggle }) {
  if (entries.length === 0) {
    return (
      <section className="bg-port-card border border-port-border rounded-lg p-4">
        <h2 className="text-lg font-semibold mb-2">{title}</h2>
        <p className="text-xs text-port-text-muted">None extracted from the source.</p>
      </section>
    );
  }
  const selectedCount = selectedIdxs.size;
  return (
    <section className="bg-port-card border border-port-border rounded-lg p-4">
      <div className="flex items-center justify-between mb-3">
        <h2 className="text-lg font-semibold">
          {title} <span className="text-sm font-normal text-port-text-muted">({selectedCount} / {entries.length} selected)</span>
        </h2>
      </div>
      <ul className="grid grid-cols-1 md:grid-cols-2 gap-2">
        {entries.map((entry, idx) => {
          const { subtitle, body } = previewCanonFragments(kind, entry);
          const bodyText = body.map((f) => f.value).join(' • ');
          const name = entry.name || '(unnamed)';
          return (
            <EntryCard
              key={`${kind}-${idx}`}
              selectable={{
                selected: selectedIdxs.has(idx),
                onToggle: () => onToggle(idx),
                label: `Include ${name}`,
              }}
              title={<div className="font-medium truncate text-sm">{name}</div>}
              body={(
                <>
                  {subtitle ? <div className="text-xs text-port-text-muted truncate">{subtitle}</div> : null}
                  {bodyText ? <div className="text-xs text-port-text-muted mt-1 line-clamp-3">{bodyText}</div> : null}
                </>
              )}
            />
          );
        })}
      </ul>
    </section>
  );
}
