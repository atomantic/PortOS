import ShotContinuityLedger from '../components/continuity/ShotContinuityLedger.jsx';
import MediaJobsQueue from '../components/media/MediaJobsQueue';
import ImageGenGallerySections from '../components/imageGen/ImageGenGallerySections';
import ImageGenHeader from '../components/imageGen/ImageGenHeader';
import ImageGenOverlays from '../components/imageGen/ImageGenOverlays';
import ImageGenWorkspace from '../components/imageGen/ImageGenWorkspace';
import { useImageGenPageRuntime } from '../components/imageGen/useImageGenPageRuntime';

export default function ImageGen() {
  const {
    form,
    backend,
    generation,
    gallery,
    header,
    settings,
    runtimeInstall,
    continuityShot,
    onContinuityChange,
  } = useImageGenPageRuntime();

  return (
    <div className="min-w-0 max-w-full space-y-3">
      <ImageGenHeader
        status={header.status}
        backends={header.backends}
        remix={header.remix}
        actions={header.actions}
      />
      {continuityShot && <ShotContinuityLedger kind={continuityShot.kind} projectId={continuityShot.id}
        draftId={continuityShot.draftId} shotId={continuityShot.shotId} onChange={onContinuityChange} />}
      <ImageGenWorkspace
        form={form}
        backend={backend}
        generation={generation}
        onSendToVideo={gallery.cards.handleSendToVideo}
      />
      <MediaJobsQueue kind="image" practiceOffer={!generation.generating} />
      <ImageGenGallerySections gallery={gallery.view} cards={gallery.cards} />
      <ImageGenOverlays
        preview={gallery.overlay}
        galleryPicker={gallery.picker}
        settings={settings}
        runtimeInstall={runtimeInstall}
      />
    </div>
  );
}
