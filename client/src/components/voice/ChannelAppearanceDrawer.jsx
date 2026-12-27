/** Shared Channel Appearance drawer: Renderer, 3D avatar (Saved humanoid / Build from portrait), and Fallback portrait. */
import { useId, useState } from 'react';
import Drawer from '../Drawer';
import { TabPanel } from '../ui/TabPills';
import AvatarPortrait from './AvatarPortrait';
import ChannelHumanoidPicker from './ChannelHumanoidPicker';
import ChannelRendererSelector from './ChannelRendererSelector';
import RiggedAvatarAuthoring from './RiggedAvatarAuthoring.jsx';

function rigStatusLabel(rig) {
  if (!rig) return null;
  if (rig.unavailable) return { text: '3D avatar unavailable', tone: 'warning', title: rig.humanoidName || rig.humanoidAvatarId || rig.mediaKey };
  if (rig.humanoidAvatarId) return { text: rig.humanoidName || 'Humanoid 3D avatar ready', tone: 'text', title: rig.humanoidName || rig.humanoidAvatarId };
  return { text: '3D avatar ready', tone: 'text', title: rig.mediaKey };
}

function DrawerContent({
  number,
  channel,
  avatars,
  humanoids,
  initialNeedsRigPrompt,
  promptSeq,
  onRenderer,
  onAvatar,
  onSelectRig,
  onDetachRig,
}) {
  const tabPrefix = useId();
  const [sourceTab, setSourceTab] = useState('humanoid');
  const [needsRigPrompt, setNeedsRigPrompt] = useState(initialNeedsRigPrompt);
  const [lastPromptSeq, setLastPromptSeq] = useState(promptSeq);
  if (promptSeq !== lastPromptSeq) {
    setLastPromptSeq(promptSeq);
    if (initialNeedsRigPrompt) setNeedsRigPrompt(true);
  }

  const hasAvailableRig = Boolean(channel.rig && !channel.rig.unavailable);
  const showRigPrompt = needsRigPrompt && !hasAvailableRig;
  const status = rigStatusLabel(channel.rig);

  const handleRendererChange = (next) => {
    if (next === 'rigged' && !hasAvailableRig) {
      setNeedsRigPrompt(true);
      return;
    }
    setNeedsRigPrompt(false);
    onRenderer(next);
  };

  const handleSelectPortraitRig = async (rig) => {
    await onSelectRig(rig, { activate: showRigPrompt });
    setNeedsRigPrompt(false);
  };

  return (
    <div className="space-y-5 text-port-text">
      <section className="space-y-2" aria-labelledby={`channel-renderer-heading-${number}`}>
        <h3 id={`channel-renderer-heading-${number}`} className="font-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-port-text-muted">
          Renderer
        </h3>
        <ChannelRendererSelector
          value={channel.renderer || 'auto'}
          ariaLabel={`Channel ${number} avatar renderer`}
          onChange={handleRendererChange}
        />
      </section>

      <section className="space-y-3 border-t border-port-border pt-4" aria-labelledby={`channel-3d-heading-${number}`}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <h3 id={`channel-3d-heading-${number}`} className="font-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-port-text-muted">
              3D avatar
            </h3>
            {status && (
              <span
                className={`truncate text-xs ${status.tone === 'warning' ? 'text-port-warning' : 'text-port-text'}`}
                title={status.title}
              >
                {status.text}
              </span>
            )}
          </div>
          {channel.rig && (
            <button
              type="button"
              onClick={onDetachRig}
              aria-label={`Detach 3D avatar from channel ${number}`}
              className="port-btn port-btn-secondary min-h-8 px-2 py-1 text-xs"
            >
              Detach
            </button>
          )}
        </div>

        {showRigPrompt && (
          <p role="status" className="rounded-lg border border-port-accent/50 bg-port-accent/10 px-3 py-2 text-xs text-port-accent-text">
            Pick a saved humanoid or switch to Build from portrait below to enable 3D avatar mode.
          </p>
        )}

        <div role="tablist" aria-label={`3D avatar source for channel ${number}`} className="grid grid-cols-2 gap-1.5">
          <button
            type="button"
            role="tab"
            id={`${tabPrefix}-tab-humanoid`}
            aria-controls={`${tabPrefix}-panel-humanoid`}
            aria-selected={sourceTab === 'humanoid'}
            onClick={() => setSourceTab('humanoid')}
            className={`min-h-10 rounded-lg border px-2.5 py-1.5 text-xs transition-colors pointer-coarse:min-h-11 ${
              sourceTab === 'humanoid'
                ? 'border-port-accent bg-port-accent/15 font-medium text-port-accent-text'
                : 'border-port-border bg-port-bg text-port-text-muted hover:text-port-text'
            }`}
          >
            Saved humanoid
          </button>
          <button
            type="button"
            role="tab"
            id={`${tabPrefix}-tab-portrait`}
            aria-controls={`${tabPrefix}-panel-portrait`}
            aria-selected={sourceTab === 'portrait'}
            onClick={() => setSourceTab('portrait')}
            className={`min-h-10 rounded-lg border px-2.5 py-1.5 text-xs transition-colors pointer-coarse:min-h-11 ${
              sourceTab === 'portrait'
                ? 'border-port-accent bg-port-accent/15 font-medium text-port-accent-text'
                : 'border-port-border bg-port-bg text-port-text-muted hover:text-port-text'
            }`}
          >
            Build from portrait
          </button>
        </div>

        <TabPanel prefix={tabPrefix} tabId={sourceTab} resetKey={sourceTab}>
          {sourceTab === 'humanoid' ? (
            <ChannelHumanoidPicker
              channel={channel}
              number={number}
              choices={humanoids}
              onSelectRig={(rig) => onSelectRig(rig, { activate: true })}
              onApplied={() => setNeedsRigPrompt(false)}
            />
          ) : (
            <RiggedAvatarAuthoring
              defaultOpen
              avatarFilename={channel.avatar}
              currentRig={channel.rig}
              onSelectRig={handleSelectPortraitRig}
            />
          )}
        </TabPanel>
      </section>

      <section className="space-y-2.5 border-t border-port-border pt-4" aria-labelledby={`channel-portrait-heading-${number}`}>
        <h3 id={`channel-portrait-heading-${number}`} className="font-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-port-text-muted">
          Fallback portrait
        </h3>
        <div role="group" aria-label={`Avatars for channel ${number}`} className="grid grid-cols-4 gap-2 sm:grid-cols-6">
          <button
            type="button"
            onClick={() => onAvatar(null)}
            aria-label="Use the default portrait"
            aria-pressed={!channel.avatar}
            title="Use the default radio operator portrait"
            className={`relative aspect-square min-h-11 min-w-11 overflow-hidden rounded-lg border ${
              !channel.avatar ? 'border-port-accent ring-2 ring-port-accent' : 'border-port-border hover:border-port-accent'
            }`}
          >
            <AvatarPortrait alt="" className="size-full object-cover" />
          </button>
          {avatars.map((avatar, position) => (
            <button
              key={avatar.filename}
              type="button"
              onClick={() => onAvatar(avatar.filename)}
              aria-label={`Assign avatar ${position + 1}`}
              aria-pressed={channel.avatar === avatar.filename}
              title="Assign this fallback portrait"
              className={`relative aspect-square min-h-11 min-w-11 overflow-hidden rounded-lg border ${
                channel.avatar === avatar.filename ? 'border-port-accent ring-2 ring-port-accent' : 'border-port-border hover:border-port-accent'
              }`}
            >
              <AvatarPortrait thumbnail filename={avatar.filename} alt="" className="size-full object-cover" />
            </button>
          ))}
        </div>
        <p className="text-xs text-port-text-muted">
          Changing the fallback portrait keeps your 3D avatar active.
        </p>
      </section>
    </div>
  );
}

export default function ChannelAppearanceDrawer({
  open,
  onClose,
  index,
  channel,
  avatars,
  humanoids,
  initialNeedsRigPrompt = false,
  promptSeq = 0,
  onRenderer,
  onAvatar,
  onSelectRig,
  onDetachRig,
}) {
  const number = (index ?? 0) + 1;
  const subtitle = channel ? `CH${number}${channel.label ? `: ${channel.label}` : ''}` : '';

  return (
    <Drawer
      open={Boolean(open && channel)}
      onClose={onClose}
      title="Channel Appearance"
      subtitle={subtitle}
      closeLabel="Close channel appearance"
      size="sm"
    >
      {open && channel && (
        <DrawerContent
          key={index}
          number={number}
          channel={channel}
          avatars={avatars}
          humanoids={humanoids}
          initialNeedsRigPrompt={initialNeedsRigPrompt}
          promptSeq={promptSeq}
          onRenderer={onRenderer}
          onAvatar={onAvatar}
          onSelectRig={onSelectRig}
          onDetachRig={onDetachRig}
        />
      )}
    </Drawer>
  );
}
