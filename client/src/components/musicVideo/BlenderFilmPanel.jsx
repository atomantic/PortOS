import { useId, useState } from 'react';
import { musicVideoFilmApi, trustImportedMusicVideoBlenderSource } from '../../services/apiMusicVideo.js';
import toast from '../ui/Toast';
import { FilmApiContext } from './blender/FilmApiContext.jsx';
import { Activity, Clapperboard, FileCode, RefreshCw, Scissors, SlidersHorizontal } from '../icons';
import TabPills, { tabButtonId, tabPanelId } from '../ui/TabPills';
import Pill from '../ui/Pill';
import useDrawerTab from '../../hooks/useDrawerTab.js';
import BlenderShotsTab from './blender/BlenderShotsTab.jsx';
import BlenderCutTab from './blender/BlenderCutTab.jsx';
import BlenderSettingsTab from './blender/BlenderSettingsTab.jsx';
import BlenderFilesTab from './blender/BlenderFilesTab.jsx';
import BlenderJobsTab from './blender/BlenderJobsTab.jsx';
import BlenderHoldNotice from './blender/BlenderHoldNotice.jsx';
import { buttonCls } from './blender/blenderStyles.js';
import { BLENDER_TAB_IDS, BLENDER_TAB_PARAM, blenderFilmSummary, isBlenderJobActive } from '../../lib/musicVideoBlender.js';
import { formatCount } from '../../lib/formatters.js';
import { FILM_LOOK_ANCHOR } from './compositionDraft.js';

export { BLENDER_TAB_PARAM };
export const BLENDER_FILM_ANCHOR = 'mv-blender-film';

const TABS = [
  { id: 'shots', label: 'Shots', icon: Clapperboard },
  { id: 'cut', label: 'Cut', icon: Scissors },
  { id: 'settings', label: 'Settings', icon: SlidersHorizontal },
  { id: 'files', label: 'Files', icon: FileCode },
  { id: 'jobs', label: 'Jobs', icon: Activity, runningKind: 'jobs' },
];

/**
 * The Blender film render style: a music video whose every shot is built and
 * animated by Python in Blender. The scripts are the source of truth for the
 * shot list; this panel drives and reviews them — Shots (timeline, list,
 * player, renders, notes), Cut (work-in-progress cuts), Settings (render
 * settings, sync, workspace, Blender setup), Files (the source) and Jobs.
 * The whole film plays in the docked preview above it ("Film (live)"), from
 * the same state. The open tab is `?btab=`. Its state is `board.blender`
 * (`useMusicVideoBlender`), read once and pushed over the socket.
 */
export default function BlenderFilmPanel({ board, api, tab: selectedTab, onTabChange, shotId, onShotChange, standalone = false }) {
  const tabPrefix = useId();
  const [reviewedId, setReviewedId] = useState(null);
  const [trusting, setTrusting] = useState(false);
  const { project, blender, audioUrl } = board;
  const [queryTab, setQueryTab] = useDrawerTab(BLENDER_TAB_PARAM, 'shots', BLENDER_TAB_IDS);
  const tab = selectedTab ?? queryTab;
  const setTab = onTabChange ?? setQueryTab;
  if (!blender) return null;
  const { state, status, error } = blender;
  const activeJobs = (state?.jobs || []).filter(isBlenderJobActive).length;
  const waitingShots = (state?.jobs || []).filter((job) => job.kind === 'render' && job.status === 'queued').length;
  const workingJobs = activeJobs - waitingShots;
  const progress = blenderFilmSummary(state);
  const toolReady = !!state?.tool?.ready && (!state.tool.executionMode || state.tool.executionMode === 'trusted-local');
  const tabs = TABS.map((entry) => (entry.id === 'jobs' ? { ...entry, count: activeJobs } : entry));

  return (
    <FilmApiContext.Provider value={api || musicVideoFilmApi}><section id={BLENDER_FILM_ANCHOR} tabIndex={-1} aria-label="Blender film" className="min-w-0 space-y-2 rounded-lg border border-port-border bg-port-card p-3 focus:outline-none">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <h3 className="text-sm font-medium">Blender film</h3>
        {/* The tabs share the title row: on a laptop every row above the shot player counts. */}
        {state && (
          <TabPills tabs={tabs} activeTab={tab} onChange={setTab} variant="pills" size="sm" mobileCompact ariaLabel="Blender film"
            controlsIdPrefix={tabPrefix} runningKind={activeJobs > 0 ? 'jobs' : null} className="min-w-0 max-w-full" />
        )}
        {state?.manifest?.title && <span className="min-w-0 truncate text-xs text-port-text-muted">{state.manifest.title}</span>}
        {state && progress.total > 0 && (
          <span className="text-xs text-port-text-muted">
            {formatCount(progress.total)} {progress.total === 1 ? 'shot' : 'shots'} · {formatCount(progress.previewReady)} previews · {formatCount(progress.finalReady)} finals current
          </span>
        )}
        {state && <Pill size="xs" tone={toolReady ? 'success' : 'warning'}>{toolReady ? `Blender${state.tool.version ? ` ${state.tool.version}` : ''} ready` : 'Blender not ready'}</Pill>}
        {workingJobs > 0 && <Pill size="xs" tone="accent">{formatCount(workingJobs)} {workingJobs === 1 ? 'job' : 'jobs'} at work</Pill>}
        {waitingShots > 0 && <Pill size="xs" tone="warning">{formatCount(waitingShots)} {waitingShots === 1 ? 'shot' : 'shots'} waiting</Pill>}
        {state && (
          <button type="button" className={`${buttonCls} ml-auto`} onClick={blender.refresh} title="Re-read the film: scripts edited on disk change what is out of date">
            <RefreshCw size={14} aria-hidden="true" /> Refresh
          </button>
        )}
      </div>

      {!state && status !== 'error' && <p role="status" className="text-xs text-port-text-muted">Loading the Blender film…</p>}
      {!state && status === 'error' && (
        <div role="alert" className="flex flex-wrap items-center gap-2 rounded border border-port-error/30 bg-port-error/5 p-2 text-xs text-port-error">
          <span className="min-w-0">Could not load the Blender film{error ? `: ${error}` : ''}</span>
          <button type="button" className={buttonCls} onClick={blender.refresh}>Retry</button>
        </div>
      )}
      {state && error && (
        <p role="status" className="flex flex-wrap items-center gap-2 text-xs text-port-warning">
          <span className="min-w-0">Could not refresh: {error}. What is shown may be out of date.</span>
          <button type="button" className={buttonCls} onClick={blender.refresh}>Retry</button>
        </p>
      )}
      {waitingShots > 0 && <BlenderHoldNotice />}
      {state?.importedCodeInert && (
        <div role="status" className="space-y-2 rounded border border-port-warning/30 bg-port-warning/5 p-2 text-xs text-port-warning">
          <p>Imported film source is available to inspect, but sync and rendering are disabled on this installation.</p>
          {!standalone && <><label><input type="checkbox" checked={reviewedId === project.id} onChange={event => setReviewedId(event.target.checked ? project.id : null)} /> I reviewed this source and trust it to run locally.</label>{' '}
            <button type="button" className={buttonCls} disabled={trusting || reviewedId !== project.id} onClick={async () => {
              setTrusting(true);
              try { await trustImportedMusicVideoBlenderSource(project.id, { silent: true }); setReviewedId(null); await blender.refresh(); }
              catch (error) { toast.error(error?.message || 'Could not trust imported Blender source'); }
              finally { setTrusting(false); }
            }}>Trust imported Blender source</button></>}
        </div>
      )}

      {state && (
        <>
          <div role="tabpanel" id={tabPanelId(tabPrefix, tab)} aria-labelledby={tabButtonId(tabPrefix, tab)} className="min-w-0">
            {tab === 'shots' && (
              <BlenderShotsTab blender={blender} project={project} audioUrl={audioUrl} onOpenPreview={board.openPreview} onOpenTab={setTab} selectedShotId={shotId} onShotChange={onShotChange} />
            )}
            {tab === 'cut' && <BlenderCutTab standalone={standalone} blender={blender} onGoToFinalRender={() => board.goToStage('review', 'mv-final-video')} />}
            {tab === 'settings' && <BlenderSettingsTab blender={blender} />}
            {tab === 'files' && <BlenderFilesTab blender={blender} />}
            {tab === 'jobs' && <BlenderJobsTab blender={blender} />}
          </div>
          {!standalone && <p className="flex min-w-0 flex-wrap items-center gap-x-2 border-t border-port-border pt-2 text-xs text-port-text-muted">
            <span className="min-w-0">Grain, gate weave, halation and tape effects are applied when the final renders. To see them over the shots now, turn on Film look in the Film (live) preview — set them in Film look.</span>
            <button type="button" className={buttonCls} onClick={() => board.goToStage('produce', FILM_LOOK_ANCHOR)}>Open Film look</button>
          </p>}
        </>
      )}
    </section></FilmApiContext.Provider>
  );
}
