import { INSTANCE_APP_ICONS, instanceAppIconAsset, resolveInstanceAppIcon } from '../../../../server/lib/http/instanceAppIcons.js';

export function refreshAppIconLinks(value) {
  const id = resolveInstanceAppIcon(value);
  const links = [
    ['icon', instanceAppIconAsset(id, 'favicon.png')],
    ['apple-touch-icon', instanceAppIconAsset(id, 'apple-touch-icon.png')],
    ['manifest', `/instance-icon/manifest.json?icon=${id}`],
  ];
  for (const [rel, href] of links) {
    document.head.querySelector(`link[rel="${rel}"]`)?.setAttribute('href', href);
  }
}

export function InstanceAppIconCard({ value, onChange, onSave, dirty, saving, error }) {
  return (
    <section aria-labelledby="instance-app-icon-heading" className="bg-port-card border border-port-border rounded-xl p-4 sm:p-5">
      <h3 id="instance-app-icon-heading" className="text-base font-semibold text-white mb-2">App icon</h3>
      <p className="text-sm text-gray-400 mb-4">
        Choose an icon for this instance’s header, sidebar, browser tabs, and Home Screen shortcuts. To update an existing iPhone or iPad shortcut, remove it and add it again after saving.
      </p>
      <fieldset disabled={saving} className="min-w-0 grid grid-cols-2 sm:grid-cols-4 gap-2 max-w-xl">
        <legend className="sr-only">App icon choices</legend>
        {INSTANCE_APP_ICONS.map(({ id, label }) => (
          <label key={id} className="min-w-0 cursor-pointer">
            <input
              type="radio"
              name="instance-app-icon"
              checked={value === id}
              onChange={() => onChange(id)}
              className="sr-only peer"
            />
            <span className="flex h-full min-w-0 flex-col items-center justify-center gap-2 p-2 text-center text-sm rounded-lg border border-port-border hover:border-port-accent peer-checked:border-port-accent peer-checked:bg-port-accent/15 peer-focus-visible:outline-2 peer-focus-visible:outline-port-accent peer-disabled:opacity-60">
              <img src={instanceAppIconAsset(id, 'apple-touch-icon.png')} alt="" width="52" height="52" className="rounded-xl" />
              <span>{label}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <button
        type="button"
        onClick={onSave}
        disabled={!dirty || saving}
        className="mt-4 min-h-10 px-4 py-2 text-sm rounded-lg bg-port-accent/20 hover:bg-port-accent/30 text-port-accent disabled:opacity-50"
      >
        {saving ? 'Saving icon…' : 'Save icon'}
      </button>
      {error && <p role="alert" className="mt-3 text-sm text-port-error break-words">{error}</p>}
    </section>
  );
}
