import ToggleSwitch from '../ToggleSwitch';

export default function MindMediaPolicyCard({ policy, backends, saving, onSave }) {
  return (
    <section aria-label="Mind render providers" className="space-y-3 rounded-xl border border-port-border bg-port-card p-3">
      <h3 className="text-sm font-semibold text-port-text">Render providers</h3>
      <p className="text-xs text-port-text-muted">Choose what Mind can use for original image and video drafts. Finished drafts go to Research. No provider fallback or automatic publishing.</p>
      <div className="flex items-center justify-between gap-2 text-xs text-port-text">
        <span>Allow drafts outside saved X</span>
        <ToggleSwitch size="sm" ariaLabel="Allow drafts outside saved X" enabled={policy.standalone === true}
          disabled={saving} onChange={() => onSave({ standalone: !policy.standalone })} />
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        {['image', 'video'].map(kind => (
          <section key={kind} aria-label={kind === 'image' ? 'Image rules' : 'Video rules'} className="space-y-2 rounded-lg border border-port-border p-2">
            <h4 className="text-xs font-semibold capitalize text-port-text">{kind}</h4>
            {backends.filter(row => row.kind === kind && row.available).map(({ backend, label, metered, quota }) => (
              <label key={backend} className="flex items-center justify-between gap-2 text-xs text-port-text">
                <span>{label}{metered && <span className="block text-port-text-muted">Paid API</span>}</span>
                <select aria-label={`${label} ${kind} rule`} className="rounded border border-port-border bg-port-bg px-2 py-1"
                  disabled={saving} value={policy[kind]?.[backend] || 'off'}
                  onChange={event => onSave({ [kind]: { [backend]: event.target.value } })}>
                  <option value="off">Off</option>
                  <option value="allow">{metered ? 'Allow paid drafts' : 'Allow'}</option>
                  {(quota || policy[kind]?.[backend] === 'quota') && <option value="quota">Only with quota</option>}
                </select>
              </label>
            ))}
          </section>
        ))}
      </div>
      <details className="text-xs text-port-text-muted">
        <summary>Providers not yet available to Mind</summary>
        <p className="mt-1">{[...new Set(backends.filter(row => !row.available).map(row => row.label))].join(', ')}. Ordinary Media Gen is unchanged. Grok’s weekly rule is preview-only until its restricted runner is verified.</p>
      </details>
    </section>
  );
}
