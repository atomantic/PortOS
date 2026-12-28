/** Shared Channel Appearance drawer: Renderer, 3D avatar (Saved humanoid / Build from portrait), and Fallback portrait. */
import { useId, useState } from 'react';
import useMounted from '../../hooks/useMounted';
import Drawer from '../Drawer';
import TabPills, { TabPanel } from '../ui/TabPills';
import AvatarPortrait from './AvatarPortrait';
import ChannelHumanoidPicker from './ChannelHumanoidPicker';
import ChannelRendererSelector from './ChannelRendererSelector';
import RiggedAvatarAuthoring from './RiggedAvatarAuthoring.jsx';
import { describeRigValidationError } from './riggedAvatarAuthoring';
import VoiceLipSyncDriverSelector from './VoiceLipSyncDriverSelector.jsx';

const SOURCE_TABS = [
  { id: 'humanoid', label: 'Saved humanoid' },
  { id: 'portrait', label: 'Build from portrait' },
];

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
  initialRigError,
  promptSeq,
  onRenderer,
  onLipSyncDriver,
  onAvatar,
  onSelectRig,
  onDetachRig,
}) {
  const tabPrefix = useId();
  const mounted = useMounted();
  const [sourceTab, setSourceTab] = useState('humanoid');
  const [needsRigPrompt, setNeedsRigPrompt] = useState(initialNeedsRigPrompt);
  const [rigError, setRigError] = useState(initialRigError);
  const [savingRenderer, setSavingRenderer] = useState(false);
  const [lastPromptSeq, setLastPromptSeq] = useState(promptSeq);
  if (promptSeq !== lastPromptSeq) {
    setLastPromptSeq(promptSeq);
    setNeedsRigPrompt(Boolean(initialNeedsRigPrompt));
    setRigError(initialRigError || '');
  }

  const hasAvailableRig = Boolean(channel.rig && !channel.rig.unavailable);
  const status = rigStatusLabel(channel.rig);

  const handleRendererChange = async (next) => {
    if (next === 'rigged' && !hasAvailableRig) {
      setRigError('');
      setNeedsRigPrompt(true);
      return;
    }
    if (next === (channel.renderer || 'auto')) {
      setNeedsRigPrompt(false);
      setRigError('');
      return;
    }
    setRigError('');
    if (next !== 'rigged') {
      setNeedsRigPrompt(false);
      onRenderer(next);
      return;
    }
    setSavingRenderer(true);
    try {
      await onRenderer(next);
      if (mounted.current) {
        setNeedsRigPrompt(false);
        setRigError('');
      }
    } catch (err) {
      if (mounted.current) {
        setRigError(describeRigValidationError(err));
        setNeedsRigPrompt(true);
      }
    } finally {
      if (mounted.current) setSavingRenderer(false);
    }
  };

  const handleSelectHumanoidRig = async (rig) => {
    setRigError('');
    await onSelectRig(rig, { activate: true });
  };

  const handleSelectPortraitRig = async (rig) => {
    setRigError('');
    await onSelectRig(rig, { activate: needsRigPrompt });
    if (mounted.current) setNeedsRigPrompt(false);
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
          disabled={savingRenderer}
          onChange={handleRendererChange}
        />
      </section>

      {hasAvailableRig && channel.renderer === 'rigged' && <VoiceLipSyncDriverSelector value={channel.lipSyncDriver} onChange={onLipSyncDriver} />}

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
              onClick={() => {
                setRigError('');
                onDetachRig();
              }}
              aria-label={`Detach 3D avatar from channel ${number}`}
              className="port-btn port-btn-secondary min-h-8 px-2 py-1 text-xs"
            >
              Detach
            </button>
          )}
        </div>

        {rigError && (
          <p role="alert" className="rounded-lg border border-port-error/50 bg-port-error/10 px-3 py-2 text-xs text-port-error-text">
            {rigError}
          </p>
        )}

        {needsRigPrompt && (
          <p role="status" className="rounded-lg border border-port-accent/50 bg-port-accent/10 px-3 py-2 text-xs text-port-accent-text">
            Pick a saved humanoid or switch to Build from portrait below to enable 3D avatar mode.
          </p>
        )}

        <TabPills
          tabs={SOURCE_TABS}
          activeTab={sourceTab}
          onChange={setSourceTab}
          variant="pills"
          size="sm"
          stretch
          ariaLabel={`3D avatar source for channel ${number}`}
          controlsIdPrefix={tabPrefix}
        />

        <TabPanel prefix={tabPrefix} tabId={sourceTab} resetKey={sourceTab}>
          {sourceTab === 'humanoid' ? (
            <ChannelHumanoidPicker
              channel={channel}
              number={number}
              choices={humanoids}
              onSelectRig={handleSelectHumanoidRig}
              onApplied={() => {
                setNeedsRigPrompt(false);
                setRigError('');
              }}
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
  initialRigError = '',
  promptSeq = 0,
  onRenderer,
  onLipSyncDriver,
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
          initialRigError={initialRigError}
          promptSeq={promptSeq}
          onRenderer={onRenderer}
          onLipSyncDriver={onLipSyncDriver}
          onAvatar={onAvatar}
          onSelectRig={onSelectRig}
          onDetachRig={onDetachRig}
        />
      )}
    </Drawer>
  );
}
