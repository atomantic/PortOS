// The Film header's actions, including the full-film export popover.
import { useCallback, useId, useLayoutEffect, useRef, useState } from 'react';
import useDismissablePopover from '../../../hooks/useDismissablePopover.js';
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
  takes, soundtrack, finishing, cuts, updateCuts, cutsError, retryCuts, stillJobs, clipJobs, developmentCount, dock,
  onView, onFocusPanel, onSwitchVersion, onReplaceBody, onChangeRequest,
}) {
  const { title } = work;
  const projectRef = useRef(null);
  const chaptersRef = useRef(null);
  const exportId = useId();
  const exportButton = useRef(null);
  const exportPanel = useRef(null);
  const [exportView, setExportView] = useState(null);
  const exportsOpen = exportView !== null;
  const closeExports = () => setExportView(null);
  useDismissablePopover(exportsOpen, closeExports, { triggerRef: exportButton, ref: [exportPanel, exportButton], event: 'pointerdown' });
  const aspectRef = useRef(null);
  const size = frameSize(finishing.frame);
  const frameLabel = `Project frame ${finishing.frame.aspect} · ${size.width}×${size.height}`;
  const showFrame = () => {
    closeExports();
    projectRef.current.parentElement.open = true;
    const target = busy || !finishing.available ? projectRef.current : aspectRef.current;
    target.focus({ preventScroll: true });
    aspectRef.current.scrollIntoView?.({ block: 'center' });
  };
  const showExports = (chapters) => {
    projectRef.current.parentElement.open = false;
    setExportView(chapters ? 'chapters' : 'film');
  };
  useLayoutEffect(() => {
    if (!exportView) return;
    const chapters = exportView === 'chapters';
    chaptersRef.current.parentElement.open = chapters;
    if (chapters) {
      chaptersRef.current.focus({ preventScroll: true });
      chaptersRef.current.scrollIntoView?.({ block: 'start' });
    } else {
      exportPanel.current.scrollTop = 0;
      exportPanel.current.focus({ preventScroll: true });
    }
  }, [exportView]);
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
      <div className="relative">
        <button ref={exportButton} type="button" className="port-studio-btn max-sm:min-h-11 max-sm:min-w-11" title="Render &amp; export"
          aria-expanded={exportsOpen} aria-controls={exportId} onClick={() => exportsOpen ? closeExports() : showExports(false)}>
          <Download size={16} className="sm:hidden" aria-hidden="true" />
          <span className="max-sm:sr-only">Render &amp; export</span>
        </button>
        <section id={exportId} ref={exportPanel} aria-label="Render &amp; export" tabIndex={-1} hidden={!exportsOpen}
          className="absolute right-0 z-30 mt-1 max-h-[calc(100dvh-7rem)] w-96 max-w-[calc(100vw-1rem)] overflow-y-auto rounded-lg border border-port-border bg-port-card p-3 text-left shadow-lg max-lg:fixed max-lg:inset-x-2 max-lg:top-28 max-lg:max-h-[calc(100dvh-8rem)] max-lg:mx-auto max-lg:w-auto max-lg:max-w-sm">
          <FilmChapters visible={exportsOpen} key={revision?.id} summaryRef={chaptersRef} workId={workId} workTitle={title} body={draft.body} plan={plan} disabled={busy}
            frame={finishing.frame} onEditFrame={showFrame} revision={revision} cuts={cuts} updateCuts={updateCuts} cutsError={cutsError} retryCuts={retryCuts} auditioning={hasUnsavedDefaultTake(plan.scenes, takes)} cutDisabled={draft.dirty || busy || soundtrack.busy || finishing.busy}
            onChange={onReplaceBody} onJump={(id) => { closeExports(); onView(id, script); }} onHoldShots={finishing.available ? finishing.holdShots : null} />
        </section>
      </div>
      <FilmProjectMenu work={work} draft={draft} renaming={rename} setRenaming={setRename} busy={busy} slotsBusy={slotsBusy}
        revision={revision} stillJobs={stillJobs} clipJobs={clipJobs} developmentCount={developmentCount}
        summaryRef={projectRef} onSwitchVersion={id => { closeExports(); onSwitchVersion(id); }}
        frameControls={<FilmFrameControls finishing={finishing} projectAspectRef={aspectRef} disabled={busy} />}
        changes={revision && <FilmVersionChanges key={`changes:${revision.id}`} workId={workId} draftId={revision.id} drafts={work.drafts}
          onPlay={(shotIds) => requestChange({ type: 'play', shotIds })}
          onCompare={(change) => requestChange({ type: 'compare', shotId: change.shotId, before: change.before, after: change.after })} />}
        chapters={<button type="button" className="port-studio-btn" onClick={() => showExports(true)}>Chapters</button>} />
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
