import CoverArtPanel from './CoverArtPanel.jsx';
import YoutubeThumbnailPanel from './YoutubeThumbnailPanel.jsx';
import PublishAssetsCard from './PublishAssetsCard.jsx';
import PublishCopyCard from './PublishCopyCard.jsx';

export { PUBLISH_FIELDS } from './PublishCopyCard.jsx';

/**
 * Publishing kit (#9281): build the release assets from the final render
 * (platform encodes, thumbnails, SRT captions, YouTube chapters), draft every
 * platform's copy in one provider call from the director's own making-of
 * notes, then edit and copy each field out.
 */
export default function PublishKitPanel({ project, publishKit, enabledTargets, children }) {
  return (
    <div className="space-y-3">
      <PublishAssetsCard key={`assets-${project?.id}`} project={project} publishKit={publishKit} />
      <PublishCopyCard key={`copy-${project?.id}`} project={project} publishKit={publishKit} enabledTargets={enabledTargets}>{children}</PublishCopyCard>
      {/* The destination board owns artwork when supplied; the standalone kit
          still exposes both tools without publishing account settings. */}
      {!children && <div className="grid items-start gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,30rem),1fr))]">
        <YoutubeThumbnailPanel key={`yt-${project?.id}`} project={project} publishKit={publishKit} />
        <CoverArtPanel key={project?.id} project={project} publishKit={publishKit} />
      </div>}
    </div>
  );
}
