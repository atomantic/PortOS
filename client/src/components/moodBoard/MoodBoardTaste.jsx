/**
 * Board taste sample: measured palette and the rule sheet from Extract taste.
 */
export default function MoodBoardTaste({ board, extracting, extractTaste, busy }) {
  const taste = board?.taste;
  const imageIds = (board?.items || []).filter((item) => item.type === 'image').map((item) => item.id);
  const sampled = new Set(taste?.sourceItemIds || []);
  const stale = Boolean(taste) && imageIds.some((id) => !sampled.has(id));

  return (
    <div className="space-y-2 border-t border-port-border pt-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-medium text-gray-300">Taste sample</h3>
        <button
          type="button"
          onClick={extractTaste}
          disabled={busy}
          className="min-h-[36px] px-2.5 text-xs rounded bg-port-bg border border-port-border text-gray-200 hover:text-white disabled:opacity-50"
        >
          {extracting ? 'Extracting taste…' : taste ? 'Extract taste again' : 'Extract taste'}
        </button>
      </div>
      {taste ? (
        <div className="space-y-2 text-xs text-gray-300">
          {taste.palette?.length ? (
            <div className="space-y-1">
              <div className="flex h-3 overflow-hidden rounded" aria-hidden="true">
                {taste.palette.map((color) => (
                  <div key={color.hex} style={{ background: color.hex, width: `${Math.max(color.share, 0.02) * 100}%` }} />
                ))}
              </div>
              <ul className="space-y-0.5">
                {taste.palette.map((color) => (
                  <li key={`${color.hex}-${color.role}`}>
                    <span className="font-mono text-gray-400">{color.hex}</span>
                    {' '}
                    {Math.round(color.share * 100)}%
                    {' · '}
                    {color.role}
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <p className="text-gray-500">No local images were measured. The rules come from notes and analyses.</p>
          )}
          <p>{taste.feels}</p>
          <ul className="list-disc pl-4 space-y-0.5">
            {(taste.rules || []).map((rule) => <li key={rule}>{rule}</li>)}
          </ul>
          {taste.avoid?.length ? <p>Avoid: {taste.avoid.join('; ')}</p> : null}
          <p>{taste.signature}</p>
          <p className="text-gray-400">{taste.application}</p>
          {stale ? <p className="text-port-warning">Pins changed since this sample. Extract taste again to include them.</p> : null}
        </div>
      ) : (
        <p className="text-xs text-gray-500">Measures the pinned images and writes a palette, a few numbered rules, and one application prompt on this board.</p>
      )}
    </div>
  );
}
