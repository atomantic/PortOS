import { FormField } from '../ui/FormField';
import { Link } from '../../lib/router/index.js';
import HostedClipFields from './HostedClipFields.jsx';
import VivixCatalogStatus from './VivixCatalogStatus.jsx';
import { hostedVideoClipOptions } from '../../lib/hostedVideoClipOptions.js';
import { useVivixCatalog } from '../../hooks/useVivixCatalog.js';
import {
  VIVIX_AVATAR_MODEL, VIVIX_DEFAULT_VIDEO_MODEL, VIVIX_VIDEO_MODELS, vivixCapabilityHint,
} from '../../lib/vivixVideoModels.js';

const SELECT_CLASS = 'w-full bg-port-bg border border-port-border rounded-lg px-2 py-2 text-sm text-white focus:outline-hidden focus:border-port-accent';

/** `clip` is the form's Vivix picks (`{ modelId, duration, resolution }`); `setClip` patches them. */
export default function VivixVideoSettings({ vivixModel, vivixAvatar, clip, setClip, width, height, handleResolutionChange }) {
  const { catalog } = useVivixCatalog();
  // A live list marks the models this key cannot call; before one loads every model is offered.
  const enabled = (id) => !catalog || catalog.bundled || !Array.isArray(catalog.available) || catalog.available.includes(id);
  const suffix = (id) => (enabled(id) ? '' : ' · not enabled for this key');
  return (
    <div className="grid grid-cols-2 gap-3">
      <FormField className="col-span-2" label="Vivix model" labelClassName="block text-xs font-medium text-gray-400 mb-1">
        <select
          id="vivix-video-model"
          value={vivixModel.id}
          onChange={(e) => setClip({ modelId: e.target.value })}
          className={SELECT_CLASS}
        >
          {VIVIX_VIDEO_MODELS.map((m) => (
            <option key={m.id} value={m.id}>
              {`${m.label} · ${m.priceNote} · ${vivixCapabilityHint(m)}${m.id === VIVIX_DEFAULT_VIDEO_MODEL ? ' (default)' : ''}${suffix(m.id)}`}
            </option>
          ))}
          <option value={VIVIX_AVATAR_MODEL.id}>
            {`${VIVIX_AVATAR_MODEL.label} · lip-sync from a start frame + audio · ${VIVIX_AVATAR_MODEL.creditsPerSec} A credits/s${suffix(VIVIX_AVATAR_MODEL.id)}`}
          </option>
        </select>
      </FormField>
      <VivixCatalogStatus className="col-span-2 -mt-1" />
      <Link to="/media/avatar-studio" className="col-span-2 -mt-1 text-xs text-port-accent underline">Direct a live avatar and record takes</Link>
      {!vivixAvatar && (
        <HostedClipFields
          backend="vivix"
          options={hostedVideoClipOptions('vivix', vivixModel.id)}
          duration={clip.duration}
          onDurationChange={(value) => setClip({ duration: value })}
          resolution={clip.resolution}
          onResolutionChange={(value) => setClip({ resolution: value })}
          shape={{
            width, height, onChange: handleResolutionChange, className: 'col-span-2',
            note: 'Sets the shape: Vivix renders the closest of 16:9, 9:16, 1:1, 4:3 or 3:4.',
          }}
        />
      )}
      <p className="col-span-2 text-[11px] text-gray-500 leading-snug">
        {vivixAvatar
          ? 'Animates the start frame (Image mode) speaking or singing the uploaded audio; the clip is as long as the audio, at 720p. Spends A credits.'
          : 'Renders on Vivix W1.2 from the prompt, start and end frames (Image mode) or reference images (Text mode). The four speeds give the same quality. Spends W credits, which are separate from A credits.'}
      </p>
    </div>
  );
}
