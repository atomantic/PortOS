import { FormField } from '../ui/FormField';
import HostedClipFields from './HostedClipFields.jsx';
import { hostedVideoClipOptions } from '../../lib/hostedVideoClipOptions.js';
import RunwayCatalogStatus from '../imageGen/RunwayCatalogStatus.jsx';
import RunwayVideoInputPanel from './RunwayVideoInputPanel.jsx';
import { RUNWAY_DEFAULT_IMAGE_VIDEO_MODEL, describeRunwayVideoRate, estimateRunwayVideoCostUsd } from '../../lib/runwayVideoModels.js';
import { formatUsd } from '../../utils/formatters';

/** `clip` is the form's Runway picks (`{ modelId, duration, resolution }`); `setClip` patches them. */
export default function RunwayVideoSettings({
  mode, runwayCatalog, runwayModel, runwaySpecial, runwayInputs, setRunwayInputs,
  clip, setClip, width, height, handleResolutionChange,
}) {
  const options = runwaySpecial ? null : hostedVideoClipOptions('runway', runwayModel?.id, { mode });
  return (
    <div className="grid grid-cols-2 gap-3">
      <div className="col-span-2"><RunwayCatalogStatus catalog={runwayCatalog} /></div>
      <FormField className="col-span-2" label="Runway model" labelClassName="block text-xs font-medium text-gray-400 mb-1">
        <select
          id="runway-video-model"
          value={runwayModel?.id || clip.modelId}
          onChange={(e) => setClip({ modelId: e.target.value })}
          className="w-full bg-port-bg border border-port-border rounded-lg px-2 py-2 text-sm text-white focus:outline-none focus:border-port-accent"
        >
          {!runwayCatalog.videoModels.some((m) => m.id === runwayModel?.id) && <option value={runwayModel?.id || clip.modelId}>{runwayModel?.label || clip.modelId} (unavailable)</option>}
          {runwayCatalog.videoModels.map((m) => (
            <option key={m.id} value={m.id}>
              {`${m.label} · ${describeRunwayVideoRate(m.id) || 'price varies'}${m.id === RUNWAY_DEFAULT_IMAGE_VIDEO_MODEL ? ' (default)' : ''}`}
            </option>
          ))}
        </select>
      </FormField>
      {runwaySpecial
        ? <RunwayVideoInputPanel key={mode} mode={mode} value={runwayInputs} onChange={setRunwayInputs} />
        : (
          <HostedClipFields
            backend="runway"
            options={options}
            duration={clip.duration}
            onDurationChange={(value) => setClip({ duration: value })}
            resolution={clip.resolution}
            onResolutionChange={(value) => setClip({ resolution: value })}
            showSize={options?.resolutions.length > 1}
            formatSize={(size) => `${size} · ${describeRunwayVideoRate(runwayModel.id, size) || 'price varies'}`}
            shape={{ width, height, onChange: handleResolutionChange, note: 'Sets the shape: Runway renders the closest aspect ratio it offers.' }}
          />
        )}
      <p className="col-span-2 text-[11px] text-gray-500 leading-snug">
        {runwaySpecial ? 'Uses your video inputs' : mode === 'image' ? 'Animates your start frame' : 'Renders from your prompt'} on the Runway API. Counts against your Runway credits
        {(() => {
          const estimate = estimateRunwayVideoCostUsd({
            modelId: runwayModel?.id, seconds: clip.duration === '' ? null : Number(clip.duration), resolution: clip.resolution,
          });
          return estimate == null ? ' — cost unknown for this model.' : ` — about ${formatUsd(estimate)} at list price.`;
        })()}
      </p>
    </div>
  );
}
