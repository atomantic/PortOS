import ToggleSwitch from '../ToggleSwitch';

export default function MindMediaPolicyCard({ policy, backends, saving, onSave }) {
  return (
    <section aria-label="Mind render providers" className="space-y-3 rounded-xl border border-port-border bg-port-card p-3">
      <h3 className="text-sm font-semibold text-port-text">Render providers</h3>
      <p className="text-xs text-port-text-muted">Media Gen providers appear here automatically. Proposals go to Review Hub and don’t spend credits. Unattended drafts require a supported route and go to Research. No provider fallback or automatic publishing.</p>
      <div className="flex items-center justify-between gap-2 text-xs text-port-text">
        <span>Allow drafts outside saved X</span>
        <ToggleSwitch size="sm" ariaLabel="Allow drafts outside saved X" enabled={policy.standalone === true}
          disabled={saving} onChange={() => onSave({ standalone: !policy.standalone })} />
      </div>
      <div className="flex items-center justify-between gap-2 text-xs text-port-text">
        <div><span>Quiet-wake local image</span>
          <p className="text-port-text-muted">At most one per day, only when the GPU and draft review queue are clear.</p>
        </div>
        <ToggleSwitch size="sm" ariaLabel="Quiet-wake local image" enabled={policy.quietWakeImage === true}
          disabled={saving} onChange={() => onSave({ quietWakeImage: !policy.quietWakeImage })} />
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        {['image', 'video'].map(kind => (
          <section key={kind} aria-label={kind === 'image' ? 'Image rules' : 'Video rules'} className="space-y-2 rounded-lg border border-port-border p-2">
            <h4 className="text-xs font-semibold capitalize text-port-text">{kind}</h4>
            {backends.filter(row => row.kind === kind).map(({ backend, label, metered, available, defaultRule }) => (
              <label key={backend} className="flex items-center justify-between gap-2 text-xs text-port-text">
                <span>{label}{metered && <span className="block text-port-text-muted">Paid API</span>}</span>
                <select aria-label={`${label} ${kind} rule`} className="rounded border border-port-border bg-port-bg px-2 py-1"
                  disabled={saving} value={policy[kind]?.[backend] ?? defaultRule ?? 'suggest'}
                  onChange={event => onSave({ [kind]: { [backend]: event.target.value } })}>
                  <option value="off">Off</option>
                  <option value="suggest">Explicit proposals only</option>
                  <option value="review">Review first</option>
                  {available && <option value="allow">{metered ? 'Allow paid drafts' : 'Allow unattended'}</option>}
                  {policy[kind]?.[backend] === 'allow' && !available && <option value="allow" disabled>Unattended unavailable</option>}
                  {policy[kind]?.[backend] === 'quota' && <option value="quota" disabled>No verified quota gate</option>}
                </select>
              </label>
            ))}
          </section>
        ))}
      </div>
      <p className="text-xs text-port-text-muted">Review first turns a draft request into a proposal. Explicit proposals only requires Mind to ask for review. Grok’s quota preview never authorizes a render.</p>
    </section>
  );
}
