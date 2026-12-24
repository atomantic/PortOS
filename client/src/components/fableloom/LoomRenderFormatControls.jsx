import { Loader2 } from '../icons';
import BackendChipStrip from '../media/BackendChipStrip';
import ListLoadError from '../ui/ListLoadError';
import { modelOptions } from './loomModelOptions';
import useLoomImageBackends from './useLoomImageBackends';
import useLoomVideoBackends from './useLoomVideoBackends';
import { FABLELOOM_RENDER_FORMATS } from '../../../../server/lib/fableLoom/fableLoomProduction.js';
import { CODEX_EFFORT_LEVELS } from '../../lib/providers/providerModels';
import { GENERATION_MODE_LABELS } from '../../../../server/lib/generationModes.js';

export default function LoomRenderFormatControls({
  assetScope, image, video, effort, setEffort, renderFormat, saveRenderFormat, savingRenderFormat,
}) {
  const { mode: imageMode, setMode: setImageMode, model: imageModel, setModel: setImageModel, modelList: imageModelList } = image;
  const { mode: videoMode, setMode: setVideoMode, model: videoModel, setModel: setVideoModel, modelList: videoModelList } = video;
  const imageBackends = useLoomImageBackends(imageMode);
  const videoBackends = useLoomVideoBackends(videoMode, assetScope === 'all');
  return (
    <div className="rounded bg-port-card border border-port-border p-2.5 space-y-2">
      <div className="text-[10px] uppercase font-semibold text-port-text-muted">Render settings</div>
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor="fableloom-render-format" className="text-[11px] text-port-text-muted w-14">Output</label>
          <select
            id="fableloom-render-format"
            value={renderFormat.formatId}
            onChange={(event) => saveRenderFormat(event.target.value)}
            disabled={savingRenderFormat}
            className="text-[11px] bg-port-bg border border-port-border rounded px-1.5 py-1 text-port-text disabled:opacity-50"
          >
            {FABLELOOM_RENDER_FORMATS.map((format) => (
              <option key={format.formatId} value={format.formatId}>
                {format.label} · {format.width}×{format.height}
              </option>
            ))}
          </select>
          {savingRenderFormat && (
            <span role="status" className="inline-flex items-center">
              <Loader2 size={11} aria-hidden="true" className="animate-spin text-port-text-muted" />
              <span className="sr-only">Saving output format</span>
            </span>
          )}
          <span className="text-[10px] text-port-text-muted">
            Shared by storyboard images and video clips; 16:9 landscape is the default.
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11px] text-port-text-muted w-14">Images</span>
          <BackendChipStrip
            availableBackends={imageBackends.backends}
            value={imageMode || 'auto'}
            onChange={(value) => {
              const nextMode = value === 'auto' ? null : value;
              setImageMode(nextMode);
              if (nextMode && nextMode !== 'local') setImageModel(null);
            }}
            size="sm"
            ariaLabel="Image provider"
          />
          {(imageMode === 'local' || !imageMode) && (
            <label htmlFor="fableloom-image-model" className="sr-only">Image model</label>
          )}
          {(imageMode === 'local' || !imageMode) && (
            <select
              id="fableloom-image-model"
              value={imageModel || ''}
              onChange={(event) => setImageModel(event.target.value || null)}
              className="text-[11px] bg-port-bg border border-port-border rounded px-1.5 py-1 text-port-text"
            >
              <option value="">Default model</option>
              {modelOptions(imageModelList.items, imageModel).map((modelOption) => (
                <option key={modelOption.id} value={modelOption.id}>{modelOption.label}</option>
              ))}
            </select>
          )}
          {image.plannedMode && (
            <span className="text-[11px] text-port-text-muted">Images render on {GENERATION_MODE_LABELS[image.plannedMode] || image.plannedMode}</span>
          )}
          {imageBackends.error && (
            <ListLoadError className="basis-full" what="image providers" error={imageBackends.error} onRetry={imageBackends.retry} />
          )}
          {imageModelList.state === 'error' && (
            <ListLoadError className="basis-full" what="image models" error={imageModelList.error} onRetry={imageModelList.retry} />
          )}
        </div>
        {assetScope === 'all' && (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] text-port-text-muted w-14">Video</span>
            <BackendChipStrip
              availableBackends={videoBackends.backends}
              value={videoMode || 'auto'}
              onChange={(value) => {
                const nextMode = value === 'auto' ? null : value;
                setVideoMode(nextMode);
                if (nextMode && nextMode !== 'local') setVideoModel(null);
              }}
              size="sm"
              ariaLabel="Video provider"
            />
            {(videoMode === 'local' || !videoMode) && (
              <label htmlFor="fableloom-video-model" className="sr-only">Video model</label>
            )}
            {(videoMode === 'local' || !videoMode) && (
              <select
                id="fableloom-video-model"
                value={videoModel || ''}
                onChange={(event) => setVideoModel(event.target.value || null)}
                className="text-[11px] bg-port-bg border border-port-border rounded px-1.5 py-1 text-port-text"
              >
                <option value="">Default model</option>
                {modelOptions(videoModelList.items, videoModel).map((modelOption) => (
                  <option key={modelOption.id} value={modelOption.id}>{modelOption.label}</option>
                ))}
              </select>
            )}
            {video.plannedMode && (
              <span className="text-[11px] text-port-text-muted">Clips render on {GENERATION_MODE_LABELS[video.plannedMode] || video.plannedMode}</span>
            )}
            {videoBackends.error && (
              <ListLoadError className="basis-full" what="video providers" error={videoBackends.error} onRetry={videoBackends.retry} />
            )}
            {videoModelList.state === 'error' && (
              <ListLoadError className="basis-full" what="video models" error={videoModelList.error} onRetry={videoModelList.retry} />
            )}
          </div>
        )}
        <div className="flex items-center gap-2">
          <label htmlFor="fableloom-render-effort" className="text-[11px] text-port-text-muted w-14">Effort</label>
          <select
            id="fableloom-render-effort"
            value={effort || ''}
            onChange={(event) => setEffort(event.target.value || null)}
            className="text-[11px] bg-port-bg border border-port-border rounded px-1.5 py-1 text-port-text"
          >
            <option value="">Provider default</option>
            {CODEX_EFFORT_LEVELS.map((level) => (
              <option key={level} value={level}>{level[0].toUpperCase() + level.slice(1)}</option>
            ))}
          </select>
          <span className="text-[10px] text-port-text-muted">Used when the selected provider supports it.</span>
        </div>
      </div>
    </div>
  );
}
