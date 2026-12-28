/** Compact 3-way renderer selector shared by the Channel Appearance drawer and Video feed tab. */

export const RENDERER_OPTIONS = Object.freeze([
  { id: 'auto', label: 'Automatic', title: 'Automatic (AvatarForcing)' },
  { id: 'still', label: 'Still portrait', title: 'Still portrait' },
  { id: 'rigged', label: '3D avatar', title: '3D avatar' },
]);

const OPTION_BY_ID = Object.freeze(Object.fromEntries(RENDERER_OPTIONS.map((option) => [option.id, option])));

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
    return { label: OPTION_BY_ID.rigged.label, tone: 'accent', title: rig?.mediaKey || OPTION_BY_ID.rigged.title };
  }
  if (renderer === 'still') {
    return { label: 'Still', tone: 'muted', title: OPTION_BY_ID.still.title };
  }
  return { label: OPTION_BY_ID.auto.label, tone: 'muted', title: OPTION_BY_ID.auto.title };
}

/** Station chip status for the on-air channel using canonical renderer labels. */
export function channelRendererStatus(channel, { runningAvatar = false } = {}) {
  const { renderer, rig } = channel || {};
  if (renderer === 'rigged') {
    if (rig?.unavailable) {
      return { label: '3D unavailable', title: rig.humanoidName || rig.humanoidAvatarId || rig.mediaKey || '3D avatar unavailable', live: false };
    }
    return { label: OPTION_BY_ID.rigged.label, title: rig?.humanoidName || rig?.mediaKey || OPTION_BY_ID.rigged.title, live: false };
  }
  if (renderer === 'still') {
    return { label: OPTION_BY_ID.still.label, title: OPTION_BY_ID.still.title, live: false };
  }
  if (runningAvatar) {
    return { label: `${OPTION_BY_ID.auto.label} · Live`, title: 'Automatic (AvatarForcing live)', live: true };
  }
  return { label: OPTION_BY_ID.auto.label, title: OPTION_BY_ID.auto.title, live: false };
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
