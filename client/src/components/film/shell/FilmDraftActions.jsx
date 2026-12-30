// The Film header's actions, including a shortcut to the cut controls in Project.
import { useCallback, useRef } from 'react';
import { passPointerFocusProps } from '../../../lib/a11yKeyboard.js';
import { formatCount } from '../../../lib/formatters.js';
import DockLayoutMenu from '../../ui/dock/DockLayoutMenu.jsx';
import FilmChapters from '../FilmChapters.jsx';
import { hasUnsavedDefaultTake } from '../filmTakes.js';
import { FILM_LAYOUT_PRESETS } from '../filmDockLayout.js';
import FilmProjectMenu from './FilmProjectMenu.jsx';
import FilmFrameControls from './FilmFrameControls.jsx';
import { frameSize } from '../../../../../server/lib/film/filmFrame.js';
import FilmVersionChanges from '../versions/FilmVersionChanges.jsx';
import {
  Aperture, BookOpen, Box, Camera, Clapperboard, Download, FileText, Film as FilmIcon, FolderOpen, Frame, Library, List, Music, SlidersHorizontal, Sparkles, Type, Users, Zap,
} from '../../icons';

export const FILM_PANEL_META = [
  { id: 'shots', title: 'Shots', icon: List },
  { id: 'stage', title: 'Stage', icon: Clapperboard },
  { id: 'ingredients', title: 'Ingredients', icon: Library },
  { id: 'script', title: 'Script', icon: FileText },
  { id: 'timeline', title: 'Timeline', icon: FilmIcon },
  { id: 'inspector', title: 'Shot Inspector', icon: SlidersHorizontal },
  { id: 'takes', title: 'Takes & Prompt', icon: Sparkles },
  { id: 'camera', title: 'Camera', icon: Camera },
  { id: 'blocking', title: 'Blocking', icon: Box },
  { id: 'effects', title: 'Effects', icon: Zap },
  { id: 'text', title: 'Text', icon: Type },
  { id: 'look', title: 'Film Look', icon: Aperture },
  { id: 'coverage', title: 'Plan coverage', icon: Frame },
  { id: 'cast', title: 'Cast', icon: Users },
  { id: 'guide', title: 'Guide', icon: BookOpen },
  { id: 'soundtrack', title: 'Soundtrack', icon: Music },
  { id: 'development', title: 'Development', icon: FolderOpen },
];

export default function FilmDraftActions({
  work, workId, draft, autosaving, rename, setRename, busy, slotsBusy, revision, script, ready, selected, plan, playingShotRef, shotId,
  takes, soundtrack, finishing, cuts, updateCuts, stillJobs, clipJobs, developmentCount, dock,
  onView, onFocusPanel, onSwitchVersion, onReplaceBody, onChangeRequest,
}) {
  const { title } = work;
  const projectRef = useRef(null);
  const chaptersRef = useRef(null);
  const aspectRef = useRef(null);
  const size = frameSize(finishing.frame);
  const frameLabel = `Project frame ${finishing.frame.aspect} · ${size.width}×${size.height}`;
  const showFrame = () => {
    projectRef.current.parentElement.open = true;
    const target = busy || !finishing.available ? projectRef.current : aspectRef.current;
    target.focus({ preventScroll: true });
    aspectRef.current.scrollIntoView?.({ block: 'center' });
  };
  // Keep one cut list, including its in-flight exports and short-shot recovery.
  const showExports = () => {
    projectRef.current.parentElement.open = true;
    const summary = chaptersRef.current;
    summary.parentElement.open = true;
    summary.focus({ preventScroll: true });
    summary.scrollIntoView?.({ block: 'start' });
  };
  // Save leaves the header once nothing is unsaved; a keyboard user on it moves to Project instead of the page body.
  const saveRef = useCallback((node) => () => {
    if (node.ownerDocument.activeElement === node) projectRef.current?.focus();
  }, []);
  // Playing or comparing changes happens on the Stage, so the menu gets out of the way.
  const requestChange = (request) => {
    projectRef.current.parentElement.open = false;
    projectRef.current.focus();
    onChangeRequest(request);
  };
  const panels = developmentCount == null ? FILM_PANEL_META : FILM_PANEL_META.map((panel) => (
    panel.id === 'development' ? { ...panel, title: `${panel.title} · ${formatCount(developmentCount)}` } : panel
  ));
  return (
    <>
      <span
        role="status"
        className={`text-[11px] max-2xl:sr-only ${(draft.dirty && !autosaving) || finishing.error ? 'text-port-warning' : 'text-port-text-muted'}`}
      >
        {draft.switchingDraft
          ? 'Creating version…'
          : autosaving ? 'Saving…' : draft.dirty
            ? 'Unsaved changes · Save before creating a version or preparing media.'
            : finishing.error
              ? 'Finishing not saved. Retry in Project.'
              : finishing.inFlight ? 'Saving finishing…' : 'Saved in Writers Room'}
      </span>
      {(draft.dirty || draft.saving) && !autosaving && (
        // aria-disabled rather than disabled: a disabled button drops keyboard focus while the save runs.
        <button
          ref={saveRef}
          type="button"
          className="port-studio-btn port-studio-btn-primary"
          aria-disabled={busy || undefined}
          onClick={() => { if (!busy) draft.handleSave(); }}
        >
          {draft.saving ? 'Saving…' : <span>Save<span className="max-sm:sr-only"> script</span></span>}
        </button>
      )}
      {script ? (
        <button
          {...passPointerFocusProps}
          type="button"
          title="Rehearse"
          className="port-studio-btn max-sm:min-h-11 max-sm:min-w-11"
          disabled={!ready}
          onClick={() => onView((selected || plan.scenes[0]).sceneId, false)}
        >
          <Clapperboard size={16} className="sm:hidden" aria-hidden="true" />
          <span className="max-sm:sr-only">Rehearse</span>
        </button>
      ) : (
        <button
          {...passPointerFocusProps}
          type="button"
          title="Read &amp; edit script"
          className="port-studio-btn max-sm:min-h-11 max-sm:min-w-11"
          onClick={() => onView(ready && (!shotId || selected) ? playingShotRef.current : undefined, true)}
        >
          <FileText size={16} className="sm:hidden" aria-hidden="true" />
          <span className="max-sm:sr-only">Read &amp; edit script</span>
        </button>
      )}
      <button type="button" className="port-studio-btn tabular-nums max-sm:min-h-11 max-sm:min-w-11 max-sm:px-1"
        title={frameLabel} aria-label={frameLabel} onClick={showFrame}>
        {finishing.frame.aspect}<span className="max-lg:hidden"> · {size.width}×{size.height}</span>
      </button>
      <button type="button" className="port-studio-btn max-sm:min-h-11 max-sm:min-w-11" title="Render &amp; export" onClick={showExports}>
        <Download size={16} className="sm:hidden" aria-hidden="true" />
        <span className="max-sm:sr-only">Render &amp; export</span>
      </button>
      <FilmProjectMenu work={work} draft={draft} renaming={rename} setRenaming={setRename} busy={busy} slotsBusy={slotsBusy}
        revision={revision} stillJobs={stillJobs} clipJobs={clipJobs} developmentCount={developmentCount}
        summaryRef={projectRef} onSwitchVersion={onSwitchVersion}
        frameControls={<FilmFrameControls finishing={finishing} projectAspectRef={aspectRef} disabled={busy} />}
        changes={revision && <FilmVersionChanges key={`changes:${revision.id}`} workId={workId} draftId={revision.id} drafts={work.drafts}
          onPlay={(shotIds) => requestChange({ type: 'play', shotIds })}
          onCompare={(change) => requestChange({ type: 'compare', shotId: change.shotId, before: change.before, after: change.after })} />}
        chapters={(
          <FilmChapters key={revision?.id} summaryRef={chaptersRef} workId={workId} workTitle={title} body={draft.body} plan={plan} disabled={busy}
            frame={finishing.frame} onEditFrame={showFrame} revision={revision} cuts={cuts} updateCuts={updateCuts} auditioning={hasUnsavedDefaultTake(plan.scenes, takes)} cutDisabled={draft.dirty || busy || soundtrack.busy || finishing.busy}
            onChange={onReplaceBody} onJump={(id) => onView(id, script)} onHoldShots={finishing.available ? finishing.holdShots : null} />
        )} />
      <DockLayoutMenu
        presets={FILM_LAYOUT_PRESETS}
        activePresetId={dock.activePresetId}
        panels={panels}
        onApplyPreset={dock.applyPreset}
        onFocusPanel={onFocusPanel}
        onResetLayout={dock.resetLayout}
        label="Film workspace layout"
      />
    </>
  );
}
