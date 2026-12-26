import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isHumanoidAvatarId } from '../../../../server/lib/humanoidAvatars/humanoidAvatarSpec.js';
import { useSocketResource } from '../../hooks/useSocketResource';
import { commitOnEnter } from '../../lib/a11yKeyboard';
import { Link } from '../../lib/router/index.js';
import { ImagePlus, Images, ScanFace, SlidersHorizontal, Trash2 } from '../icons';
import { listHumanoidAvatars } from '../../services/apiHumanoidAvatars';
import { addAvatarToLibrary, patchAvatarChannel, removeAvatarFromLibrary, saveAvatarChannels } from '../../services/apiVoiceAvatar';
import GalleryImagePicker from '../imageGen/GalleryImagePicker';
import AvatarPortrait from './AvatarPortrait';
import MediaPreview from '../media/MediaPreview';
import { normalizeImage } from '../media/normalize';
import useHydratedPreviewRoute from '../../hooks/useHydratedPreviewRoute';
import ConfirmButtonPair from '../ui/ConfirmButtonPair';
import toast from '../ui/Toast';
import AvatarCreator from './AvatarCreator.jsx';
import ChannelAgentEditor from './ChannelAgentEditor';
import ChannelHumanoidPicker from './ChannelHumanoidPicker';
import RiggedAvatarAuthoring from './RiggedAvatarAuthoring.jsx';
import { avatarImageSrc, countChannelAgentOverrides, useAvatarLibrary } from './useAvatarLibrary';

const key = 'satphone-key inline-flex min-h-11 items-center justify-center gap-1.5 rounded-lg border px-3 font-mono text-xs font-semibold uppercase tracking-wider disabled:opacity-45';
const LABEL_MAX = 24;
const EMPTY_AVATARS = [];
const AVATAR_EVENTS = ['voice:avatar:library:changed'];
const resolveAvatarPreview = async () => null;

async function loadHumanoids({ signal }) {
  const result = await listHumanoidAvatars({}, { signal, silent: true });
  if (!Array.isArray(result?.avatars) || result.avatars.some(item => !isHumanoidAvatarId(item?.id)
    || typeof item.spec?.name !== 'string' || !item.spec.name.trim()
    || typeof item.build?.backend !== 'string' || !item.build.backend.trim())) {
    throw new Error('Invalid humanoid list');
  }
  return result.avatars;
}

function ChannelRow({ index, channel, active, avatars, agentDefaults, tuneRequestSeq = 0, onSelect, onLabel, onAvatar, onAgent, onRenderer, onSelectRig, humanoids, onToggleHumanoids }) {
  const [picking, setPicking] = useState(false);
  const row = useRef(null);
  useEffect(() => {
    if (tuneRequestSeq) row.current?.scrollIntoView?.({ block: 'start' });
  }, [tuneRequestSeq]);
  const [tuning, setTuning] = useState(() => tuneRequestSeq > 0);
  const [lastTuneSeq, setLastTuneSeq] = useState(tuneRequestSeq);
  if (tuneRequestSeq !== lastTuneSeq) {
    setLastTuneSeq(tuneRequestSeq);
    if (tuneRequestSeq > 0) setTuning(true);
  }
  const tunedCount = countChannelAgentOverrides(channel.agent);
  const [label, setLabel] = useState(channel.label);
  const [lastSaved, setLastSaved] = useState(channel.label);
  // Follow edits from other tabs without clobbering an unsaved local edit.
  if (channel.label !== lastSaved) {
    setLastSaved(channel.label);
    setLabel(channel.label);
  }
  const commitLabel = () => { if (label.trim() !== channel.label) onLabel(label.trim()); };
  const number = index + 1;
  const pick = (filename) => { setPicking(false); onAvatar(filename); };

  return (
    <li ref={row} className="flex scroll-mt-2 flex-col gap-2 rounded-xl border border-port-border bg-port-bg p-2">
      <div className="flex min-w-0 items-center gap-2">
        <button
          type="button"
          onClick={onSelect}
          aria-pressed={active}
          title={active ? `Channel ${number} is on air` : `Switch the handset to channel ${number}`}
          className={`${key} shrink-0 ${active ? 'text-port-accent-text border-port-accent' : ''}`}
          data-active={active ? 'true' : 'false'}
        >
          {`CH${number}`}
        </button>
        <button
          type="button"
          onClick={() => setPicking((open) => !open)}
          aria-expanded={picking}
          aria-label={`Choose the avatar for channel ${number}`}
          title="Choose this channel's avatar"
          className="relative size-11 shrink-0 overflow-hidden rounded-lg border border-port-border hover:border-port-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-port-accent"
        >
          <AvatarPortrait thumbnail filename={channel.avatar} alt="" className="size-full object-cover" />
        </button>
        <label htmlFor={`avatar-channel-label-${index}`} className="sr-only">{`Channel ${number} name`}</label>
        <input
          id={`avatar-channel-label-${index}`}
          type="text"
          value={label}
          maxLength={LABEL_MAX}
          placeholder={`Channel ${number}`}
          onChange={(event) => setLabel(event.target.value)}
          onBlur={commitLabel}
          onKeyDown={commitOnEnter}
          className="min-h-11 min-w-0 flex-1 rounded-lg border border-port-border bg-port-card px-2.5 font-mono text-xs text-port-text placeholder:text-port-text-muted focus:border-port-accent"
        />
        <button
          type="button"
          onClick={() => setTuning((open) => !open)}
          aria-expanded={tuning}
          aria-label={`Tune the agent on channel ${number}`}
          title={tunedCount ? `${tunedCount} setting${tunedCount === 1 ? '' : 's'} tuned for this channel` : 'Tune this channel\'s voice, LLM and persona'}
          className={`${key} relative shrink-0 px-2.5 ${tunedCount ? 'text-port-accent-text' : ''}`}
        >
          <SlidersHorizontal size={14} aria-hidden="true" />
          {tunedCount > 0 && <span aria-hidden="true" className="font-mono text-[10px]">{tunedCount}</span>}
        </button>
      </div>
      <ChannelHumanoidPicker key={channel.avatar} number={number} channel={channel}
        choices={humanoids} onRenderer={onRenderer} onSelectRig={onSelectRig} onToggle={onToggleHumanoids} />
      {channel.avatar && (
        <RiggedAvatarAuthoring avatarFilename={channel.avatar} currentRig={channel.rig} onSelectRig={onSelectRig} />
      )}
      {tuning && <ChannelAgentEditor number={number} agent={channel.agent} defaults={agentDefaults} onSave={onAgent} />}
      {picking && (
        <div role="group" aria-label={`Avatars for channel ${number}`} className="grid grid-cols-4 gap-1.5 sm:grid-cols-6">
          {channel.rig && <p className="col-span-full text-xs text-port-warning">Changing this portrait also detaches the channel’s 3D avatar.</p>}
          <button
            type="button"
            onClick={() => pick(null)}
            aria-label="Use the default portrait"
            aria-pressed={!channel.avatar}
            title="Use the default radio operator portrait"
            className={`relative aspect-square min-h-11 min-w-11 overflow-hidden rounded-lg border ${!channel.avatar ? 'border-port-accent ring-2 ring-port-accent' : 'border-port-border hover:border-port-accent'}`}
          >
            <AvatarPortrait alt="" className="size-full object-cover" />
          </button>
          {avatars.map((avatar, position) => (
            <button
              key={avatar.filename}
              type="button"
              onClick={() => pick(avatar.filename)}
              aria-label={`Assign avatar ${position + 1}`}
              aria-pressed={channel.avatar === avatar.filename}
              title="Assign this avatar"
              className={`relative aspect-square min-h-11 min-w-11 overflow-hidden rounded-lg border ${channel.avatar === avatar.filename ? 'border-port-accent ring-2 ring-port-accent' : 'border-port-border hover:border-port-accent'}`}
            >
              <AvatarPortrait thumbnail filename={avatar.filename} alt="" className="size-full object-cover" />
            </button>
          ))}
        </div>
      )}
    </li>
  );
}

/**
 * Avatar library and channels for the Voice Call station. Avatars live in the shared
 * Avatars media collection (they federate with it); channel assignments and each
 * channel's agent tuning are this install's own.
 */
export default function AvatarChannelsPanel({ agentDefaults, tuneRequest = null }) {
  const { data: library, error, loading, refetch, updateData } = useAvatarLibrary();
  // One list for all six channels, only while a picker is open.
  const [pickerIndex, setPickerIndex] = useState(null);
  const humanoids = useSocketResource(loadHumanoids, { events: AVATAR_EVENTS, enabled: pickerIndex !== null });
  const [galleryOpen, setGalleryOpen] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(null);
  const [removing, setRemoving] = useState(false);
  const removingRef = useRef(false);

  // Each edit names one channel and field; the server merges it, so overlapping edits all land.
  const saveChannel = (index, change) => patchAvatarChannel(index, change).then(updateData);
  const editChannel = (index, change) => saveChannel(index, change).catch(() => {});
  const fileAvatar = useCallback((filename) => {
    addAvatarToLibrary(filename).then((next) => {
      updateData(next);
      toast.success('Avatar added');
    }).catch(() => {});
  }, [updateData]);
  const remove = async (filename) => {
    if (removingRef.current) return;
    removingRef.current = true;
    setRemoving(true);
    try {
      const next = await removeAvatarFromLibrary(filename);
      updateData(next);
      setConfirmRemove(null);
    } catch {
      // request() already toasted the failure; keep confirmation open so the user can retry or cancel.
    } finally {
      removingRef.current = false;
      setRemoving(false);
    }
  };

  const avatars = library?.avatars ?? EMPTY_AVATARS;
  const galleryItems = useMemo(() => avatars.map(({ filename, addedAt }) => normalizeImage({
    filename, createdAt: addedAt, path: avatarImageSrc(filename), compact: true,
  })), [avatars]);
  const [preview, setPreview] = useHydratedPreviewRoute(galleryItems, { paramName: 'avatarPreview', resolveItem: resolveAvatarPreview });
  // A stale URL can outlive collection membership. Do not edit unrelated gallery items here.
  const avatarPreview = preview && galleryItems.some((item) => item.key === preview.key) ? preview : null;

  return (
    <section aria-labelledby="avatar-channels-heading" className="flex min-w-0 flex-col gap-3 rounded-2xl border border-port-border bg-port-card p-3.5 text-port-text sm:p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <ScanFace size={15} aria-hidden="true" className="shrink-0 text-port-accent" />
          <h2 id="avatar-channels-heading" className="font-mono text-xs font-semibold uppercase tracking-[0.14em]">
            Avatars & channels
          </h2>
        </div>
        {library?.collectionId && (
          <Link to={`/media/collections/${library.collectionId}`} className="inline-flex items-center gap-1 text-xs text-port-text-muted hover:text-port-accent">
            <Images size={13} aria-hidden="true" />
            {library.collectionName} collection
          </Link>
        )}
      </div>

      {loading && !library && <p role="status" className="text-sm text-port-text-muted">Loading channels…</p>}
      {error && (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-sm text-port-error-text">{library ? 'Could not refresh channels.' : 'Could not load channels.'}</p>
          <button type="button" className="port-btn port-btn-secondary text-xs" onClick={refetch}>Retry channels</button>
        </div>
      )}

      {library && (
        <>
          <p className="text-xs text-port-text-muted">
            Use a saved humanoid or select a channel’s portrait to build a 3D avatar from a photo.
          </p>
          <ol aria-label="Transceiver channels" className="flex flex-col gap-2">
            {library.channels.map((channel, index) => (
              <ChannelRow
                key={index}
                index={index}
                channel={channel}
                active={library.active === index}
                avatars={avatars}
                agentDefaults={agentDefaults}
                tuneRequestSeq={tuneRequest?.index === index ? tuneRequest.seq : 0}
                onSelect={() => saveAvatarChannels({ active: index }).then(updateData).catch(() => {})}
                onLabel={(label) => editChannel(index, { label })}
                onAvatar={(avatar) => editChannel(index, { avatar })}
                onAgent={(agent) => editChannel(index, { agent })}
                onRenderer={(renderer) => editChannel(index, { renderer })}
                humanoids={pickerIndex === index ? humanoids : null}
                onToggleHumanoids={() => setPickerIndex(current => current === index ? null : index)}
                onSelectRig={(rig) => patchAvatarChannel(index, {
                  ...(rig.humanoidAvatarId && { renderer: 'rigged' }),
                  rig: { ...rig, sourceAvatar: channel.avatar ?? null },
                }, { silent: true }).then(updateData)}
              />
            ))}
          </ol>

          <div className="flex flex-col gap-2 border-t border-port-border pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-mono text-[10px] uppercase tracking-[0.14em] text-port-text-muted">
                Avatars ({avatars.length})
              </h3>
              <button type="button" onClick={() => setGalleryOpen(true)} className={key}>
                <ImagePlus size={13} aria-hidden="true" />
                Add from gallery
              </button>
            </div>
            {avatars.length === 0 ? (
              <p className="text-xs text-port-text-muted">
                No portraits yet. Generate one below or add a gallery image. Portraits sync to your other PortOS machines with the collection.
              </p>
            ) : (
              <ul className="grid grid-cols-3 gap-2 sm:grid-cols-4 xl:grid-cols-6">
                {avatars.map((avatar, position) => (
                  <li key={avatar.filename} className="flex flex-col gap-1">
                    <button type="button" onClick={() => setPreview(galleryItems[position])}
                      aria-label={`Open avatar ${position + 1} in media editor`} title="Preview and edit this avatar"
                      className="aspect-square min-h-11 min-w-11 overflow-hidden rounded-lg border border-port-border hover:border-port-accent focus-visible:ring-2 focus-visible:ring-port-accent">
                      <AvatarPortrait thumbnail filename={avatar.filename} alt="" className="size-full object-cover" />
                    </button>
                    {confirmRemove === avatar.filename ? (
                      <ConfirmButtonPair
                        ariaLabel={`Remove avatar ${position + 1} from the collection?`}
                        confirmText="Remove"
                        onConfirm={() => remove(avatar.filename)}
                        onCancel={() => setConfirmRemove(null)}
                        busy={removing}
                        responsiveTouchTargets
                        stacked
                      />
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmRemove(avatar.filename)}
                        aria-label={`Remove avatar ${position + 1} from the collection`}
                        title="Remove from Avatars (the gallery image stays)"
                        className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-port-border text-port-text-muted hover:border-port-error hover:text-port-error-text"
                      >
                        <Trash2 size={13} aria-hidden="true" />
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="border-t border-port-border pt-3">
            <AvatarCreator onCreated={fileAvatar} />
          </div>
        </>
      )}

      {avatarPreview && (
        <MediaPreview preview={avatarPreview} setPreview={setPreview} items={galleryItems} imageCollectionName="Avatars" />
      )}
      <GalleryImagePicker
        open={galleryOpen}
        onClose={() => setGalleryOpen(false)}
        allowUpload
        onSelect={(item) => {
          setGalleryOpen(false);
          if (item?.filename) fileAvatar(item.filename);
        }}
      />
    </section>
  );
}
