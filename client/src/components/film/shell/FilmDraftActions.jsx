// The Film header's action cluster: status, script and version buttons, cuts, bundle export and the layout menu.
import { formatCount } from '../../../lib/formatters.js';
import { Link } from '../../../lib/router/index.js';
import DockLayoutMenu from '../../ui/dock/DockLayoutMenu.jsx';
import FilmChapters from '../FilmChapters.jsx';
import { hasUnsavedDefaultTake } from '../filmTakes.js';
import { FILM_LAYOUT_PRESETS } from '../filmDockLayout.js';
import FilmProjectMenu from './FilmProjectMenu.jsx';
import FilmBundleMenu from './FilmBundleMenu.jsx';
import FilmVersionChanges from '../versions/FilmVersionChanges.jsx';
import ProjectReviewButton from '../../projectReview/ProjectReviewButton.jsx';
import { downloadBlob } from '../../../lib/downloadBlob.js';
import {
  Aperture, BookOpen, Box, Clapperboard, FileText, Film as FilmIcon, FolderOpen, List, Music, Sparkles, Users, Zap,
} from '../../icons';

const editPath = (id) => `/writers-room/works/${encodeURIComponent(id)}`;

const FILM_PANEL_META = [
  { id: 'shots', title: 'Shots', icon: List },
  { id: 'stage', title: 'Stage', icon: Clapperboard },
  { id: 'script', title: 'Script', icon: FileText },
  { id: 'timeline', title: 'Timeline', icon: FilmIcon },
  { id: 'takes', title: 'Takes & Prompt', icon: Sparkles },
  { id: 'blocking', title: 'Blocking', icon: Box },
  { id: 'effects', title: 'Effects', icon: Zap },
  { id: 'look', title: 'Film Look', icon: Aperture },
  { id: 'cast', title: 'Cast', icon: Users },
  { id: 'guide', title: 'Guide', icon: BookOpen },
  { id: 'soundtrack', title: 'Soundtrack', icon: Music },
  { id: 'development', title: 'Development', icon: FolderOpen },
];

export default function FilmDraftActions({
  work, workId, draft, rename, setRename, busy, slotsBusy, revision, script, ready, selected, plan, playingShotRef, shotId,
  takes, castLoaded, soundtrack, finishing, stillJobs, clipJobs, developmentCount, dock,
  onView, onOpenCast, onFocusPanel, onSwitchVersion, onReplaceBody, onChangeRequest,
}) {
  const { title } = work;
  return (
    <>
      <span
        role="status"
        className={`text-[11px] max-2xl:sr-only ${draft.dirty ? 'text-port-warning' : 'text-port-text-muted'}`}
      >
        {draft.switchingDraft
          ? 'Creating version…'
          : draft.dirty
            ? 'Unsaved changes · Save before creating a version or preparing media.'
            : 'Saved in Writers Room'}
      </span>
      <FilmProjectMenu work={work} draft={draft} renaming={rename} setRenaming={setRename} busy={busy} slotsBusy={slotsBusy}
        revision={revision} stillJobs={stillJobs} clipJobs={clipJobs} onSwitchVersion={onSwitchVersion} />
      {revision && <FilmVersionChanges key={`changes:${revision.id}`} workId={workId} draftId={revision.id} drafts={work.drafts}
        onPlay={(shotIds) => onChangeRequest({ type: 'play', shotIds })}
        onCompare={(change) => onChangeRequest({ type: 'compare', shotId: change.shotId, before: change.before, after: change.after })} />}
      {script ? (
        <button
          type="button"
          className="port-studio-btn"
          disabled={!ready}
          onClick={() => onView((selected || plan.scenes[0]).sceneId, false)}
        >
          Rehearse
        </button>
      ) : (
        <button
          type="button"
          className="port-studio-btn"
          onClick={() => onView(ready && (!shotId || selected) ? playingShotRef.current : undefined, true)}
        >
          Read &amp; edit script
        </button>
      )}
      <button
        type="button"
        className={`port-studio-btn ${draft.dirty ? 'port-studio-btn-primary' : ''}`}
        disabled={!draft.dirty || busy}
        onClick={draft.handleSave}
      >
        {draft.saving ? 'Saving…' : 'Save script'}
      </button>
      <button
        type="button"
        className="port-studio-btn"
        disabled={slotsBusy}
        onClick={() => draft.handleSnapshot()}
      >
        New version
      </button>
      <button
        type="button"
        className="port-studio-btn"
        aria-expanded={castLoaded}
        onClick={onOpenCast}
      >
        Cast
      </button>
      <button type="button" className="port-studio-btn" title="Open the Development library" onClick={() => onFocusPanel('development')}>
        <FolderOpen size={14} aria-hidden="true" /> Artifacts{developmentCount != null && ' · ' + formatCount(developmentCount)}
      </button>
      <button
        type="button"
        className="port-studio-btn"
        onClick={() => downloadBlob(draft.body, `${title}.fountain`, 'text/plain')}
      >
        Export .fountain
      </button>
      <FilmChapters key={revision?.id} workId={workId} workTitle={title} body={draft.body} plan={plan} disabled={busy}
        revision={revision} auditioning={hasUnsavedDefaultTake(plan.scenes, takes)} cutDisabled={draft.dirty || busy || soundtrack.busy || finishing.busy}
        onChange={onReplaceBody} onJump={(id) => onView(id, script)} onHoldShots={finishing.available ? finishing.holdShots : null} />
      <ProjectReviewButton kind="film" targetId={workId} title={title} />
      <FilmBundleMenu workId={workId} developmentCount={developmentCount} disabled={slotsBusy} />
      <Link to={editPath(workId)} className="port-studio-btn max-lg:hidden" title="Edit in Writers Room">
        Writers Room
      </Link>
      <DockLayoutMenu
        presets={FILM_LAYOUT_PRESETS}
        activePresetId={dock.activePresetId}
        panels={FILM_PANEL_META}
        onApplyPreset={dock.applyPreset}
        onFocusPanel={onFocusPanel}
        onResetLayout={dock.resetLayout}
        label="Film workspace layout"
      />
    </>
  );
}
