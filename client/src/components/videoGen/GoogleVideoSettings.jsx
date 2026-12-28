import { FormField } from '../ui/FormField';
import HostedClipFields from './HostedClipFields.jsx';
import { hostedVideoClipOptions } from '../../lib/hostedVideoClipOptions.js';
import { GOOGLE_DEFAULT_VIDEO_MODEL, GOOGLE_VIDEO_MODELS } from '../../lib/googleVideoModels.js';

const SELECT_CLASS = 'w-full bg-port-bg border border-port-border rounded-lg px-2 py-2 text-sm text-white focus:outline-hidden focus:border-port-accent';

/** `clip` is the form's Veo picks (`{ modelId, duration, resolution, generateAudio }`); `setClip` patches them. */
export default function GoogleVideoSettings({ googleModel, clip, setClip, width, height, handleResolutionChange }) {
  return (
    <div className="grid grid-cols-2 gap-3">
      <FormField className="col-span-2" label="Veo model" labelClassName="block text-xs font-medium text-gray-400 mb-1">
        <select
          id="google-video-model"
          value={googleModel.id}
          onChange={(e) => setClip({ modelId: e.target.value })}
          className={SELECT_CLASS}
        >
          {GOOGLE_VIDEO_MODELS.map((m) => (
            <option key={m.id} value={m.id}>
              {`${m.label} · ${m.priceNote}${m.id === GOOGLE_DEFAULT_VIDEO_MODEL ? ' (default)' : ''}`}
            </option>
          ))}
        </select>
      </FormField>
      <HostedClipFields
        backend="google"
        options={hostedVideoClipOptions('google', googleModel.id)}
        duration={clip.duration}
        onDurationChange={(value) => setClip({ duration: value })}
        resolution={clip.resolution}
        onResolutionChange={(value) => setClip({ resolution: value })}
        generateAudio={clip.generateAudio}
        onAudioChange={(value) => setClip({ generateAudio: value })}
        shape={{
          width, height, onChange: handleResolutionChange, className: 'col-span-2',
          note: 'Sets the shape: Veo renders 16:9 or 9:16, whichever is closer (a start frame sets its own).',
        }}
      />
      <p className="col-span-2 text-[11px] text-gray-500 leading-snug">
        Renders on Google Cloud Agent Platform from the prompt, a start frame (Image mode) or reference images (Text mode, Veo 3.1,
        8-second clips). Billed to your Google Cloud account at {googleModel.priceNote}; the billing console shows the exact charge.
      </p>
    </div>
  );
}
