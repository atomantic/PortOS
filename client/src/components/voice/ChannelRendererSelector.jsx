/** Compact 3-way renderer selector shared by the Channel Appearance drawer and Video feed tab. */

export const RENDERER_OPTIONS = Object.freeze([
  { id: 'auto', label: 'Automatic', title: 'Automatic (AvatarForcing)' },
  { id: 'still', label: 'Still portrait', title: 'Still portrait' },
  { id: 'rigged', label: '3D avatar', title: '3D avatar' },
]);

/** Short status badge for a compact channel row. */
export function channelRendererBadge(channel) {
  const { renderer, rig } = channel || {};
  if (renderer === 'rigged') {
    if (rig?.unavailable) {
      return { label: '3D unavailable', tone: 'warning', title: rig.humanoidName || rig.humanoidAvatarId || rig.mediaKey || '3D avatar unavailable' };
    }
    const name = rig?.humanoidName;
    if (name) return { label: `3D: ${name}`, tone: 'accent', title: name };
    if (rig?.humanoidAvatarId) return { label: '3D: Humanoid', tone: 'accent', title: rig.humanoidAvatarId };
    return { label: '3D avatar', tone: 'accent', title: rig?.mediaKey || '3D avatar' };
  }
  if (renderer === 'still') {
    return { label: 'Still', tone: 'muted', title: 'Still portrait' };
  }
  return { label: 'Automatic', tone: 'muted', title: 'Automatic (AvatarForcing)' };
}

export default function ChannelRendererSelector({ value = 'auto', onChange, ariaLabel, disabled = false }) {
  const current = value || 'auto';
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className="grid grid-cols-3 gap-1 rounded-lg border border-port-border bg-port-bg p-1"
    >
      {RENDERER_OPTIONS.map((option) => {
        const active = current === option.id;
        return (
          <button
            key={option.id}
            type="button"
            disabled={disabled}
            aria-pressed={active}
            title={option.title}
            onClick={() => onChange(option.id)}
            className={`min-h-9 rounded-md border px-2 py-1 font-mono text-[11px] transition-colors pointer-coarse:min-h-11 disabled:opacity-45 ${
              active
                ? 'border-port-accent bg-port-accent/15 font-semibold text-port-accent-text'
                : 'border-transparent text-port-text-muted hover:text-port-text'
            }`}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
