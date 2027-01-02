import { ArrowRight, Bookmark } from '../icons';
import ReleaseNativeRenders from './ReleaseNativeRenders.jsx';
import OtioExportPanel from '../musicVideo/OtioExportPanel.jsx';
import DcpPanel from '../musicVideo/DcpPanel.jsx';
import FestivalPacketPanel from '../musicVideo/FestivalPacketPanel.jsx';
import FestivalVariantsPanel from '../musicVideo/FestivalVariantsPanel.jsx';
import PublishCard from '../musicVideo/publish/PublishCard.jsx';
import PublishKitPanel from '../musicVideo/publish/PublishKitPanel.jsx';
import PublishPostingPanel from '../musicVideo/publish/PublishPostingPanel.jsx';
import PublishPlatformsPanel from '../musicVideo/publish/PublishPlatformsPanel.jsx';
import PublishCrossLinksPanel from '../musicVideo/publish/PublishCrossLinksPanel.jsx';
import CampaignPlannerPanel from '../musicVideo/publish/CampaignPlannerPanel.jsx';
import PromotionPlanPanel from '../musicVideo/publish/PromotionPlanPanel.jsx';
import FlyerPanel from '../musicVideo/FlyerPanel.jsx';
import { formatCount } from '../../lib/formatters.js';

/**
 * Publish: the release kit made from the final render (encodes, thumbnails,
 * captions, chapters), the per-platform copy (#9281), and posting it through
 * the PortOS Browser with a review before every post (#9282), only to the
 * platforms the director turned on (#9287), cross-links between those posts,
 * a printable QR flyer to the video, then a promotion plan of dated steps
 * for the director with reminders. The delivery cards a release does not
 * always need (editable cut, DCP, festival packet and variants, promotion
 * plan) start folded and load only once opened.
 */
export default function MediaPublishManager({ board }) {
  const { project, locked, publishKit, publishing, excerpts, goToStage } = board;
  const makingOfItems = project?.makingOfStory?.items?.length || 0;
  const makingOfPosts = project?.makingOfStory?.posts?.length || 0;
  return (
    <fieldset id="mv-publish-kit" disabled={locked} className="min-w-0 space-y-3">
      {project?.source?.timelineId && <ReleaseNativeRenders project={project} replaceProject={board.replaceProject} />}
      <PublishKitPanel project={project} publishKit={publishKit} enabledTargets={publishing?.enabledTargets}>
        {publishing && (save => (
          <PublishPostingPanel project={project} publishing={publishing} excerpts={excerpts} copySaving={!!publishKit.saving}>
            {renderPost => (
              <PublishPlatformsPanel publishing={publishing} project={project} replaceProject={board.replaceProject} save={save} renderPost={renderPost} />
            )}
          </PublishPostingPanel>
        ))}
      </PublishKitPanel>
      {publishing && <PublishCrossLinksPanel project={project} publishing={publishing} />}
      {goToStage && (
        <PublishCard projectId={project?.id} cardId="making-of" label="Making of & behind the scenes" icon={Bookmark}
          summary={makingOfItems || makingOfPosts ? `${formatCount(makingOfItems, { fallback: '0' })} saved · ${formatCount(makingOfPosts, { fallback: '0' })} posts` : ''}>
          <p className="text-port-text-muted">Collect bloopers, before/after comparisons, reference sheets, and clips tagged during production, and stage follow-up Making-Of threads.</p>
          <div>
            <button type="button" onClick={() => goToStage('making-of')}
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded border border-port-border bg-port-bg px-3 py-1.5 text-xs font-medium text-port-text hover:border-port-accent/60 pointer-fine:sm:min-h-[32px]">
              Open Making of <ArrowRight size={13} aria-hidden="true" />
            </button>
          </div>
        </PublishCard>
      )}
      <CampaignPlannerPanel key={`campaign-${project?.id}`} project={project} />
      <FlyerPanel key={`flyer-${project?.id}`} project={project} publishKit={publishKit} />
      {project && !project.source?.timelineId && <OtioExportPanel key={`otio-${project.id}`} projectId={project.id} defaultOpen={false} />}
      <DcpPanel project={project} dcp={publishKit.dcp} defaultOpen={false} />
      <FestivalPacketPanel project={project} defaultOpen={false} />
      {project && !project.source?.timelineId && <FestivalVariantsPanel project={project} defaultOpen={false} />}
      <PromotionPlanPanel project={project} defaultOpen={false} />
    </fieldset>
  );
}
