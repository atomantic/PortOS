/**
 * FableLoom editor — the full-bleed visual workspace for one loom.
 *
 * URL is the source of truth: /fableloom/:loomId/plan is the series workspace;
 * /fableloom/:loomId/:episodeId selects an episode, /outline switches that
 * episode to its text outline, /board shows one path as storyboard panels
 * (its fork picks in ?via=), and /:nodeId selects a scene in the graph. The
 * full-screen player rides ?play=1.
 * Left: the scene-graph canvas (stacks top-to-bottom under the `lg` rail
 * breakpoint). Right rail: the selected scene's editor, or the
 * structure/review panel when nothing is selected. On small screens a
 * selected scene slides up over the graph as a dismissible details sheet.
 * The page never scrolls (the app `<main>` is `overflow-hidden` for this
 * route), so the stacked graph/rail split is sized in percentages of the pane
 * left under the header, and the header demotes its actions into an
 * `OverflowMenu` on phones — `vh` sizing here silently pushes the rail's
 * content off-screen.
 */

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import AddToThreadButton from '../components/threads/AddToThreadButton.jsx';
import { Link, Navigate, useNavigate, useParams, useSearchParams } from '../lib/router/index.js';
import { ArrowLeft, Download, BookOpenText, LayoutGrid, ListTree, PencilLine, Plus, Settings, Sparkles, Trash2, Waypoints, Workflow as WorkflowIcon, X } from '../components/icons';
import toast from '../components/ui/Toast';
import Drawer from '../components/Drawer';
import ConfirmButtonPair from '../components/ui/ConfirmButtonPair';
import { FormField } from '../components/ui/FormField.jsx';
import Modal from '../components/ui/Modal';
import OverflowMenu from '../components/ui/OverflowMenu';
import ListLoadError from '../components/ui/ListLoadError';
import PageSkeleton from '../components/ui/PageSkeleton';
import PageHeader from '../components/PageHeader';
import TabPills, { TabPanel } from '../components/ui/TabPills';
import { useSocketResource } from '../hooks/useSocketResource';
import { useAsyncAction } from '../hooks/useAsyncAction';
import { useConfirmDelete } from '../hooks/useConfirmDelete';
import useFableLoomAiRun from '../hooks/useFableLoomAiRun';
import useContainerWidth from '../hooks/useContainerWidth';
import useFocusTrap, { useFocusTrapPortalRef } from '../hooks/useFocusTrap';
import useMediaQuery from '../hooks/useMediaQuery';
import { useEscLayer } from '../hooks/useEscLayer';
import { useScrollLock } from '../hooks/useScrollLock';
import LoomBoard from '../components/fableloom/LoomBoard';
import LoomCanvas from '../components/fableloom/LoomCanvas';
import LoomEpisodeOutline from '../components/fableloom/LoomEpisodeOutline';
import LoomEpisodeFeedback from '../components/fableloom/LoomEpisodeFeedback';
import LoomMediaJobWatchers from '../components/fableloom/LoomMediaJobWatchers';
import LoomNodeEditor from '../components/fableloom/LoomNodeEditor';
import useSceneImage from '../components/fableloom/useSceneImage';
import useSceneVideo from '../components/fableloom/useSceneVideo';
import useRecordForm from '../components/fableloom/useRecordForm';
import LoomValidationPanel from '../components/fableloom/LoomValidationPanel';
import LoomAiRunStatus from '../components/fableloom/LoomAiRunStatus';
import { lazyWithReload } from '../lib/lazyWithReload.js';
import { fieldClass, labelClass } from '../components/fableloom/fieldStyles';
import {
  buildFableLoomVideoRequest,
} from '../components/fableloom/sceneMediaRequests';
import { fableLoomMediaReadiness } from '../lib/fableLoomReadiness';
import { buildFalH3MaxPrompt } from '../lib/falVideoHandoff';
import { composeStyledPrompt } from '../lib/composeStyledPrompt';
import { universeStylePreset } from '../lib/universeStylePreset';
import { LOOM_ORIENTATION, LOOM_STACK_WIDTH } from '../lib/loomLayout';
import { asFableLoomRenderSettings } from '../../../server/lib/fableLoom/fableLoomProduction.js';
import { fableLoomBoardPick } from '../../../server/lib/fableLoom/fableLoomBoard.js';
import { withMainClip } from '../../../server/lib/fableLoom/fableLoomClips.js';
import {
  addLoomEpisode,
  addLoomNode,
  deleteLoomEpisode,
  getLoom,
  updateLoomEpisode,
  updateLoomNode,
  startLoomFalVideo,
  listLoomFalVideos,
  listLoomMediaJobs,
  cancelLoomFalVideo,
  weaveLoomEpisode,
} from '../services/apiFableLoom.js';

import { generateVideo, generateImage } from '../services/apiImageVideo.js';
import { getPipelineSeries } from '../services/apiPipeline.js';
import { getUniverse } from '../services/apiUniverseBuilder.js';
import useRecordTitle from '../hooks/useRecordTitle.js';

// Phone-first sizing: a 44px touch target next to the overflow trigger, then
// the denser desktop row from `sm` up. Base and variants never both set the
// same utility — with no tailwind-merge, two border colors resolve by
// stylesheet order, not by class-string order.
const headerActionBase = 'flex min-h-[44px] items-center gap-1 rounded border px-2.5 py-2 text-xs pointer-fine:sm:min-h-[36px] sm:py-1.5';
const headerActionClass = `${headerActionBase} border-port-border hover:border-port-accent`;
const headerPlayClass = `${headerActionBase} border-port-accent bg-port-accent text-port-on-accent`;

const LOOM_EVENTS = ['fableloom:changed'];

// A new still needs its own approval, as it does on the server.
const withSceneImage = (image, imageJobId) => (scene) => ({
  ...scene,
  image,
  imageJobId,
  ...(scene.visualCanon ? { visualCanon: { ...scene.visualCanon, storyboardImageApproved: false } } : {}),
});

// Workspaces, drawers and modals that open on demand load their own chunk, so the story route
// ships only the graph/board/outline views it lands on.
const LoomSeriesPlan = lazyWithReload(() => import('../components/fableloom/LoomSeriesPlan'));
const LoomEpisodeOutlinePlanner = lazyWithReload(() => import('../components/fableloom/LoomEpisodeOutlinePlanner'));
const LoomImageComposer = lazyWithReload(() => import('../components/fableloom/LoomImageComposer'));
const LoomPlayPanel = lazyWithReload(() => import('../components/fableloom/LoomPlayPanel'));
const LoomExportModal = lazyWithReload(() => import('../components/fableloom/LoomExportModal'));
const LoomSettingsDrawer = lazyWithReload(() => import('../components/fableloom/LoomSettingsDrawer'));

export default function FableLoomStory({ view = 'graph' }) {
  const { loomId, episodeId, nodeId } = useParams();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [loom, setLoom] = useState(null);
  const { backend: videoBackend, provider: videoProvider, clipLabel, retry: retryVideoBackend } = useSceneVideo(loom);
  const { backend: imageBackend, provider: imageProvider, retry: retryImageBackend } = useSceneImage(loom);
  useRecordTitle(loom && loom.id === loomId ? loom.name : null);
  // The series this loom is soft-linked to, resolved for the header backlink.
  // `seriesId` is a soft ref: deleting the series is allowed and leaves the id
  // dangling, so an unresolvable id renders NO chip rather than a dead link.
  const [linkedSeries, setLinkedSeries] = useState(null);
  const [linkedSeriesStatus, setLinkedSeriesStatus] = useState('idle');
  const [linkedUniverse, setLinkedUniverse] = useState(null);
  const [linkedUniverseStatus, setLinkedUniverseStatus] = useState('idle');
  // nodeId -> { image?: job snapshot, video?: job snapshot }. The page owns
  // this so the graph card and editor rail display one shared lifecycle and the
  // socket hook mounts exactly once per job.
  const [mediaJobs, setMediaJobs] = useState({});
  const mediaJobsRef = useRef(mediaJobs);
  mediaJobsRef.current = mediaJobs;
  const [imageComposer, setImageComposer] = useState(null);
  const [notFound, setNotFound] = useState(false);
  // A non-404 read failure (offline, 5xx) is retryable; only a real 404 means the loom is gone.
  const [loadError, setLoadError] = useState(null);
  const [reloadCount, setReloadCount] = useState(0);
  // Late responses from a previously open loom must not overwrite the current one:
  // `loom.id !== loomId` renders the skeleton and the load effect would not re-run.
  const activeLoomIdRef = useRef(loomId);
  activeLoomIdRef.current = loomId;
  const loomRef = useRef(loom);
  loomRef.current = loom;
  // The server names every changed story, also one changed by a finished render, another tab or an agent.
  const { data: changedLoom, refetch: rereadLoom } = useSocketResource(
    () => getLoom(loomId, { silent: true }),
    { events: LOOM_EVENTS, resourceKey: loomId, matchesEvent: (change) => change?.id === loomId, immediate: false },
  );
  const applyLoomUpdate = useCallback((next) => {
    if (!next?.id || next.id !== activeLoomIdRef.current) return;
    // The answer to an own save can arrive after a later change was read.
    if (next.updatedAt < loomRef.current?.updatedAt) rereadLoom();
    setLoom(next);
  }, [rereadLoom]);
  // Card positions that are on screen and not saved yet, by scene id.
  const unsavedPositionsRef = useRef(new Map());
  // Only a newer story replaces the one on screen, which may already show a render or a move that is being saved.
  const applyNewerLoom = useCallback((next) => {
    if (next?.id !== activeLoomIdRef.current) return;
    const positions = unsavedPositionsRef.current;
    setLoom((prev) => (prev?.id === next.id && !(next.updatedAt > prev.updatedAt) ? prev : {
      ...next,
      episodes: next.episodes.map((item) => ({
        ...item,
        nodes: item.nodes.map((scene) => (positions.has(scene.id) ? { ...scene, pos: positions.get(scene.id) } : scene)),
      })),
    }));
  }, []);
  useEffect(() => {
    if (changedLoom) applyNewerLoom(changedLoom);
  }, [changedLoom, applyNewerLoom]);
  const [setupOpen, setSetupOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  // Once opened the export modal stays mounted (hidden) so closing it keeps the job id and socket subscription.
  const [exportMountedFor, setExportMountedFor] = useState(null);
  if (exportOpen && loom && exportMountedFor !== loom.id) setExportMountedFor(loom.id);
  const playOpen = searchParams.get('play') === '1';
  useScrollLock(playOpen);
  const seriesPlanOpen = episodeId === 'plan';
  const outlineOpen = view === 'outline';
  const boardOpen = view === 'board';
  const via = useMemo(() => (searchParams.get('via') || '').split(',').filter(Boolean), [searchParams]);
  // Orientation keys off the PAGE, not the canvas. The canvas is the leftover
  // after the 380–420px rail on `lg+`, so measuring it would stack a laptop graph
  // while the rail is still beside it.
  const [pageRef, pageWidth] = useContainerWidth();
  const graphOrientation = pageWidth > 0
    ? (pageWidth < LOOM_STACK_WIDTH ? LOOM_ORIENTATION.TB : LOOM_ORIENTATION.LR)
    : undefined;

  useEffect(() => {
    let canceled = false;
    setLoom(null);
    setNotFound(false);
    setLoadError(null);
    setMediaJobs({});
    unsavedPositionsRef.current.clear();
    getLoom(loomId, { silent: true })
      .then((l) => { if (!canceled) applyNewerLoom(l); })
      .catch((err) => {
        if (canceled) return;
        if (err?.status === 404 || err?.code === 'NOT_FOUND') setNotFound(true);
        else setLoadError(err || new Error('Request failed'));
      });
    return () => { canceled = true; };
  }, [loomId, reloadCount, applyNewerLoom]);

  const linkedSeriesId = loom?.seriesId || null;
  useEffect(() => {
    if (!linkedSeriesId) {
      setLinkedSeries(null);
      setLinkedSeriesStatus('idle');
      return undefined;
    }
    let canceled = false;
    setLinkedSeries(null);
    setLinkedSeriesStatus('loading');
    getPipelineSeries(linkedSeriesId, { silent: true })
      .then((series) => {
        if (canceled) return;
        setLinkedSeries(series || null);
        setLinkedSeriesStatus(series ? 'ready' : 'unavailable');
      })
      .catch(() => {
        if (canceled) return;
        setLinkedSeries(null);
        setLinkedSeriesStatus('unavailable');
      });
    return () => { canceled = true; };
  }, [linkedSeriesId]);

  // A loom normally carries universeId directly. The series fallback covers
  // older/hand-linked records whose visual context exists only on the series.
  const linkedUniverseId = loom?.universeId || linkedSeries?.universeId || null;
  useEffect(() => {
    if (!linkedUniverseId) {
      setLinkedUniverse(null);
      setLinkedUniverseStatus('idle');
      return undefined;
    }
    let canceled = false;
    setLinkedUniverse(null);
    setLinkedUniverseStatus('loading');
    getUniverse(linkedUniverseId, { silent: true })
      .then((universe) => {
        if (canceled) return;
        setLinkedUniverse(universe || null);
        setLinkedUniverseStatus(universe ? 'ready' : 'unavailable');
      })
      .catch(() => {
        if (canceled) return;
        setLinkedUniverse(null);
        setLinkedUniverseStatus('unavailable');
      });
    return () => { canceled = true; };
  }, [linkedUniverseId]);

  const seriesStylePending = Boolean(linkedSeriesId)
    && linkedSeriesStatus !== 'ready'
    && linkedSeriesStatus !== 'unavailable';
  const universeStylePending = Boolean(linkedUniverseId)
    && linkedUniverseStatus !== 'ready'
    && linkedUniverseStatus !== 'unavailable';
  const styleContextLoading = seriesStylePending || universeStylePending;
  const styleContextUnavailable = Boolean(linkedUniverseId) && linkedUniverseStatus === 'unavailable';
  const generationDisabledReason = styleContextLoading
    ? 'Loading linked universe style…'
    : styleContextUnavailable
      ? 'Linked universe style is unavailable'
      : '';

  const episode = seriesPlanOpen ? null : loom?.episodes.find((e) => e.id === episodeId) || null;
  const node = episode?.nodes.find((n) => n.id === nodeId) || null;
  // The fal.ai browser handoff types its prompt straight into fal's form, with no
  // server compile, so it adds the linked universe and series style itself.
  const falStylePreset = useMemo(
    () => universeStylePreset(linkedUniverse, linkedSeries),
    [linkedSeries, linkedUniverse],
  );
  const mediaReadiness = useMemo(
    () => fableLoomMediaReadiness(loom, episode),
    [loom, episode],
  );
  const mediaWorkflowBlocked = Boolean(episode?.nodes?.length && !mediaReadiness.ready);
  const mediaGenerationDisabledReason = mediaWorkflowBlocked
    ? mediaReadiness.reason
    : generationDisabledReason;

  const setSceneMediaJob = useCallback((targetNodeId, kind, nextJob) => {
    setMediaJobs((prev) => {
      const currentNodeJobs = prev[targetNodeId] || {};
      if (nextJob) {
        return { ...prev, [targetNodeId]: { ...currentNodeJobs, [kind]: nextJob } };
      }
      const nextNodeJobs = { ...currentNodeJobs };
      delete nextNodeJobs[kind];
      if (Object.keys(nextNodeJobs).length > 0) return { ...prev, [targetNodeId]: nextNodeJobs };
      const next = { ...prev };
      delete next[targetNodeId];
      return next;
    });
  }, []);

  // Bind a job writer to the loom the request started on, so a slow response
  // after navigating away cannot plant a job on the newly opened loom.
  const scopeMediaJob = useCallback((targetLoomId) => (targetNodeId, kind, nextJob) => {
    if (activeLoomIdRef.current === targetLoomId) setSceneMediaJob(targetNodeId, kind, nextJob);
  }, [setSceneMediaJob]);

  const handleMediaJobUpdate = useCallback((targetNodeId, kind, jobId, progress) => {
    setMediaJobs((prev) => {
      const current = prev[targetNodeId]?.[kind];
      if (!current || current.jobId !== jobId) return prev;
      return {
        ...prev,
        [targetNodeId]: {
          ...prev[targetNodeId],
          [kind]: { ...current, ...progress, jobId },
        },
      };
    });
  }, []);

  const applySceneMedia = useCallback((targetNodeId, change, targetLoomId = activeLoomIdRef.current) => {
    setLoom((prev) => (prev && prev.id === targetLoomId ? {
      ...prev,
      episodes: prev.episodes.map((item) => ({
        ...item,
        nodes: item.nodes.map((scene) => (scene.id === targetNodeId ? change(scene) : scene)),
      })),
    } : prev));
  }, []);

  const handleMediaJobTerminal = useCallback((targetNodeId, kind, jobId, progress) => {
    const label = kind === 'video' ? 'video' : 'image';
    if (progress.status === 'failed') {
      toast.error(`Scene ${label} generation failed${progress.error ? `: ${progress.error}` : ''}`);
      return;
    }
    if (progress.status === 'canceled') return;
    if (progress.status !== 'completed') return;
    if (mediaJobsRef.current[targetNodeId]?.[kind]?.role) {
      // A batch render: the server keeps an image or clip the author chose since, so the story read decides.
      setSceneMediaJob(targetNodeId, kind, null);
      return;
    }

    if (kind === 'image') {
      applySceneMedia(targetNodeId, withSceneImage(progress.filename, jobId));
    } else {
      applySceneMedia(targetNodeId, (scene) => withMainClip(scene, progress.videoHistoryId || jobId));
    }
    setSceneMediaJob(targetNodeId, kind, null);
    toast.success(progress.source === 'fal-browser' ? 'Scene video ready from fal.ai' : `Scene ${label} ready`);
  }, [applySceneMedia, setSceneMediaJob]);

  const submitSceneImage = useCallback(async (targetNode, imageRequest) => {
    const targetLoomId = loom.id;
    const setJob = scopeMediaJob(targetLoomId);
    if (mediaWorkflowBlocked) {
      toast.error(mediaReadiness.reason);
      return null;
    }
    if (styleContextLoading || styleContextUnavailable) {
      toast.error(generationDisabledReason || 'Scene style is not ready');
      return null;
    }

    const savedNode = episode.nodes.find(item => item.id === targetNode.id);
    if (savedNode?.imagePrompt !== targetNode.imagePrompt) {
      const updated = await updateLoomNode(loom.id, episodeId, targetNode.id, { imagePrompt: targetNode.imagePrompt }, { silent: true });
      applyLoomUpdate(updated);
    }
    setJob(targetNode.id, 'image', { jobId: null, status: 'submitting', progress: 0 });
    const queued = await generateImage(imageRequest, { silent: true })
      .catch((err) => {
        setJob(targetNode.id, 'image', {
          jobId: null, status: 'failed', progress: 0, error: err.message || 'Could not start the render',
        });
        toast.error(`Could not start scene image: ${err.message || 'Render request failed'}`);
        return null;
      });
    if (!queued) return null;
    // External SD-API renders synchronously: its generationId identifies the
    // completed request, not a media-job record. The server has already filed
    // the image onto the scene, so swap the preview immediately and do not
    // mount a watcher that would poll a nonexistent queue job.
    if (!queued.jobId && queued.filename) {
      applySceneMedia(targetNode.id, withSceneImage(queued.filename, queued.generationId || null), targetLoomId);
      setJob(targetNode.id, 'image', null);
      toast.success('Scene image ready');
      return queued;
    }
    // `generationId` was the queue id on older route responses, but external
    // synchronous results carry no status. Keep that compatibility without
    // confusing their transient generation id for a pollable job.
    const jobId = queued.jobId || (queued.status ? queued.generationId : null);
    if (!jobId) {
      const error = 'Image generator returned no job id';
      setJob(targetNode.id, 'image', { jobId: null, status: 'failed', progress: 0, error });
      toast.error(error);
      return null;
    }
    setJob(targetNode.id, 'image', {
      jobId, status: queued.status || 'queued', progress: 0,
    });
    toast.success('Scene image queued');
    return queued;
  }, [applyLoomUpdate, applySceneMedia, episode, episodeId, generationDisabledReason, loom, mediaReadiness.reason, mediaWorkflowBlocked, scopeMediaJob, styleContextLoading, styleContextUnavailable]);

  const queueSceneImage = useCallback((targetNode) => {
    if (!imageBackend) {
      retryImageBackend();
      toast.error('Still reading which image provider Auto uses. Try again in a moment, or choose a provider in Story settings.');
      return;
    }
    setImageComposer({ loomId, episodeId, node: targetNode });
  }, [loomId, episodeId, imageBackend, retryImageBackend]);

  const queueSceneVideo = useCallback(async (targetNode) => {
    const targetLoomId = loom.id;
    const setJob = scopeMediaJob(targetLoomId);
    const prompt = (targetNode?.videoPrompt || '').trim() || (targetNode?.prose || '').trim();
    if (!prompt) {
      toast.error('Write the scene first');
      return null;
    }
    if (mediaWorkflowBlocked) {
      toast.error(mediaReadiness.reason);
      return null;
    }
    if (styleContextLoading || styleContextUnavailable) {
      toast.error(generationDisabledReason || 'Scene style is not ready');
      return null;
    }
    if (!videoBackend) {
      retryVideoBackend();
      toast.error('Still reading which video provider Auto uses. Try again in a moment, or choose a provider in Story settings.');
      return null;
    }

    setJob(targetNode.id, 'video', { jobId: null, status: 'submitting', progress: 0 });
    const queued = await generateVideo(buildFableLoomVideoRequest({
      loom, episodeId, node: targetNode, backend: videoBackend,
    }), { silent: true }).catch((err) => {
      setJob(targetNode.id, 'video', {
        jobId: null, status: 'failed', progress: 0, error: err.message || 'Could not start the render',
      });
      if (!err.toasted) toast.error(`Could not start scene video: ${err.message || 'Render request failed'}`);
      return null;
    });
    if (!queued) return null;
    const jobId = queued.jobId || queued.generationId;
    if (!jobId) {
      const error = 'Video generator returned no job id';
      setJob(targetNode.id, 'video', { jobId: null, status: 'failed', progress: 0, error });
      toast.error(error);
      return null;
    }
    setJob(targetNode.id, 'video', {
      jobId, status: queued.status || 'queued', progress: 0,
    });
    toast.success(`Scene video queued: ${clipLabel(targetNode)}`);
    return queued;
  }, [clipLabel, episodeId, generationDisabledReason, loom, mediaReadiness.reason, mediaWorkflowBlocked, retryVideoBackend, scopeMediaJob, styleContextLoading, styleContextUnavailable, videoBackend]);

  const automateFalSceneVideo = useCallback(async (targetNode) => {
    const targetLoomId = loom.id;
    const setJob = scopeMediaJob(targetLoomId);
    const prompt = (targetNode?.videoPrompt || '').trim() || (targetNode?.prose || '').trim();
    if (!prompt) {
      toast.error('Write the scene first');
      return null;
    }
    if (!targetNode?.image) {
      toast.error('Generate a scene image first so fal.ai has a starting frame');
      return null;
    }
    if (mediaWorkflowBlocked) {
      toast.error(mediaReadiness.reason);
      return null;
    }
    if (styleContextLoading || styleContextUnavailable) {
      toast.error(generationDisabledReason || 'Scene style is not ready');
      return null;
    }
    const request = buildFableLoomVideoRequest({
      loom, episodeId, node: targetNode,
    });
    const styled = composeStyledPrompt(request.prompt, request.negativePrompt, falStylePreset);
    const fullPrompt = buildFalH3MaxPrompt(styled.prompt, styled.negativePrompt);
    const render = asFableLoomRenderSettings(loom?.renderSettings);
    setJob(targetNode.id, 'video', {
      jobId: null,
      source: 'fal-browser',
      status: 'submitting',
      statusMsg: 'Starting fal.ai browser automation…',
    });
    const queued = await startLoomFalVideo(
      loom.id,
      episodeId,
      targetNode.id,
      { prompt: fullPrompt, aspectRatio: render.aspectRatio },
      { silent: true },
    ).catch((error) => {
      setJob(targetNode.id, 'video', {
        jobId: null,
        source: 'fal-browser',
        status: 'failed',
        error: error.message || 'Could not start fal.ai browser automation',
      });
      toast.error(`Could not start fal.ai video: ${error.message || 'Browser automation failed'}`);
      return null;
    });
    if (!queued) return null;
    setJob(targetNode.id, 'video', { ...queued, jobId: queued.id });
    toast.success(queued.status === 'queued' ? 'fal.ai scene video queued' : 'fal.ai scene video already running');
    return queued;
  }, [episodeId, falStylePreset, generationDisabledReason, loom, mediaReadiness.reason, mediaWorkflowBlocked, scopeMediaJob, styleContextLoading, styleContextUnavailable]);

  const cancelFalSceneVideo = useCallback(async (targetNode, job) => {
    const targetLoomId = loom.id;
    const canceled = await cancelLoomFalVideo(targetLoomId, episodeId, targetNode.id, job.jobId, { silent: true })
      .catch((error) => {
        toast.error(`Could not cancel fal.ai video: ${error.message || 'Request failed'}`);
        return null;
      });
    if (!canceled) return null;
    scopeMediaJob(targetLoomId)(targetNode.id, 'video', { ...canceled, jobId: canceled.id });
    toast.success('fal.ai scene video canceled');
    return canceled;
  }, [episodeId, loom, scopeMediaJob]);

  // Reload recovery: ask the server which fal.ai browser jobs and media queue
  // jobs are still active for this episode and reattach their watchers.
  const hydratedLoomId = loom?.id;
  const hydrateEpisodeId = !seriesPlanOpen && hydratedLoomId ? episodeId : null;
  useEffect(() => {
    if (!hydratedLoomId || !hydrateEpisodeId) return undefined;
    let canceled = false;
    const adopt = (active) => {
      if (canceled || !Array.isArray(active)) return;
      setMediaJobs((prev) => {
        let next = prev;
        for (const { kind, ...job } of active) {
          if (prev[job.nodeId]?.[kind]?.jobId) continue;
          next = { ...next, [job.nodeId]: { ...next[job.nodeId], [kind]: job } };
        }
        return next;
      });
    };
    const ignoreFailure = () => {
      // Reattach is best-effort; starting a render still reports its own state.
    };
    listLoomFalVideos(hydratedLoomId, hydrateEpisodeId, { silent: true })
      .then((active) => adopt(active.map((job) => ({ ...job, kind: 'video', jobId: job.id }))))
      .catch(ignoreFailure);
    // Hold and exit clips are left out: a finished job in the video slot becomes the scene's main clip.
    listLoomMediaJobs(hydratedLoomId, hydrateEpisodeId, { silent: true })
      .then((active) => adopt(active.filter(({ kind, role }) => kind === 'image' || !role || role === 'entry')))
      .catch(ignoreFailure);
    return () => { canceled = true; };
  }, [hydratedLoomId, hydrateEpisodeId]);

  const basePath = `/fableloom/${loomId}`;
  const episodePath = useCallback(
    (epId, nId) => `${basePath}/${epId}${nId ? `/${nId}` : ''}`,
    [basePath],
  );
  // Node selection navigates (URL is the selection) and keeps the play
  // drawer's ?play=1 across the move.
  const selectNode = (id) => {
    navigate(episodePath(episodeId, id) + (playOpen ? '?play=1' : ''));
  };
  const clearNodeSelection = () => {
    navigate(episodePath(episodeId) + (playOpen ? '?play=1' : ''));
  };
  // Below lg the scene details render as a modal bottom sheet over the graph;
  // from lg up they are the persistent side rail.
  const desktopRail = useMediaQuery('(min-width: 64rem)');
  const sceneSheetOpen = Boolean(node) && !desktopRail;
  const sceneSheetRef = useRef(null);
  const sceneSheetBackdropRef = useFocusTrapPortalRef(sceneSheetRef);
  const sceneSheetCloseRef = useRef(null);
  useFocusTrap(sceneSheetOpen, sceneSheetRef, { initialFocusRef: sceneSheetCloseRef });
  useEscLayer(sceneSheetOpen, clearNodeSelection);

  const setPlayOpen = (open) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (open) next.set('play', '1');
      else next.delete('play');
      return next;
    }, { replace: true });
  };

  const handleAddEpisode = async () => {
    const updated = await addLoomEpisode(loomId, { title: `Episode ${(loom?.episodes.length || 0) + 1}` })
      .catch(() => null);
    // A late response must not navigate the user back to the loom they left.
    if (updated && activeLoomIdRef.current === loomId) {
      applyLoomUpdate(updated);
      const added = updated.episodes[updated.episodes.length - 1];
      navigate(episodePath(added.id));
      setSetupOpen(true);
    }
  };

  // A rewrite changes scene text server-side (per chunk, so even a failed run
  // moved some). Re-read the record and drop the scene selection: an open
  // scene editor still holds the pre-rewrite text and would write it back on
  // its next blur-save.
  const handleRewritten = async ({ refetch = true } = {}) => {
    if (nodeId) navigate(episodePath(episodeId, null) + (playOpen ? '?play=1' : ''));
    if (!refetch) return;
    const fresh = await getLoom(loomId, { silent: true }).catch(() => null);
    applyLoomUpdate(fresh);
  };

  const handleAddNode = async () => {
    const updated = await addLoomNode(loomId, episode.id, { title: 'New scene' }).catch(() => null);
    if (updated && activeLoomIdRef.current === loomId) {
      applyLoomUpdate(updated);
      const ep = updated.episodes.find((e) => e.id === episode.id);
      const added = ep?.nodes[ep.nodes.length - 1];
      if (added) navigate(episodePath(episode.id, added.id));
    }
  };

  // One list drives both header shapes: labelled buttons from `sm` up, and the
  // same actions inside the overflow menu on phones, where five buttons plus
  // the loom title ran off the right edge of the screen.
  const headerActions = [
    { id: 'export', label: 'Export story', short: 'Export', icon: Download, onSelect: () => setExportOpen(true) },
    { id: 'settings', label: 'Story settings', short: 'Settings', icon: Settings, onSelect: () => setSettingsOpen(true) },
    ...(episode ? [
      { id: 'add-scene', label: 'Add scene', short: 'Scene', icon: Plus, onSelect: handleAddNode },
      { id: 'edit-episode', label: 'Edit episode', hint: 'Edit episode title and synopsis', icon: PencilLine, onSelect: () => setSetupOpen(true) },
      { id: 'weave', label: 'Weave', hint: 'Weave this episode with AI', icon: Sparkles, onSelect: () => setSetupOpen(true) },
    ] : []),
  ];

  const handleMoveNode = (movedNodeId, pos) => {
    // Optimistic: fold the new position into local state, persist silently.
    // The echo is NOT folded back in — pos is already exact client-side, and
    // replacing the loom would re-layout the whole canvas a second time.
    const savedPos = episode.nodes.find((n) => n.id === movedNodeId)?.pos;
    const targetLoomId = loomId;
    const placeNode = (nextPos) => setLoom((prev) => (!prev || prev.id !== targetLoomId ? prev : {
      ...prev,
      episodes: prev.episodes.map((e) => (e.id !== episode.id ? e : {
        ...e,
        nodes: e.nodes.map((n) => (n.id === movedNodeId ? { ...n, pos: nextPos } : n)),
      })),
    }));
    placeNode(pos);
    unsavedPositionsRef.current.set(movedNodeId, pos);
    // A failed save toasts (request default) and the node returns to the server-held position.
    updateLoomNode(loomId, episode.id, movedNodeId, { pos }).catch(() => placeNode(savedPos)).finally(() => {
      if (unsavedPositionsRef.current.get(movedNodeId) === pos) unsavedPositionsRef.current.delete(movedNodeId);
    });
  };

  if (loadError) {
    return (
      <div className="p-8 max-w-xl mx-auto space-y-3">
        <ListLoadError what="this loom" error={loadError} onRetry={() => setReloadCount((n) => n + 1)} />
        <Link to="/fableloom" className="text-port-accent text-sm hover:underline">Back to FableLoom</Link>
      </div>
    );
  }
  if (notFound) {
    return (
      <div className="p-8 text-center">
        <p className="text-sm text-port-text-muted">This loom no longer exists.</p>
        <Link to="/fableloom" className="text-port-accent text-sm hover:underline">Back to FableLoom</Link>
      </div>
    );
  }
  if (!loom || loom.id !== loomId) {
    return <PageSkeleton label="Loading loom" fullHeight padded sidebar={false} />;
  }

  // Route normalization: a loom without episodes starts in series planning;
  // an established loom opens its first episode. The reserved `plan` id is
  // the series view.
  if (!episodeId && !loom.episodes.length) {
    return <Navigate to={`${basePath}/plan`} replace />;
  }
  if (!seriesPlanOpen && !episode && loom.episodes.length) {
    return <Navigate to={episodePath(loom.episodes[0].id)} replace />;
  }
  if (!seriesPlanOpen && episodeId && !episode) {
    return <Navigate to={basePath} replace />;
  }

  return (
    <div ref={pageRef} className="h-full flex flex-col">
      <LoomMediaJobWatchers
        jobs={mediaJobs}
        onUpdate={handleMediaJobUpdate}
        onTerminal={handleMediaJobTerminal}
      />
      <div className="shrink-0">
        <PageHeader
          compact
          leading={
            <Link to="/fableloom" className="shrink-0 pointer-coarse:min-h-11 pointer-coarse:min-w-11 inline-flex items-center justify-center text-port-text-muted hover:text-port-text" aria-label="Back to FableLoom">
              <ArrowLeft size={18} />
            </Link>
          }
          icon={Waypoints}
          title={loom.name}
          actions={
            <>
              {linkedSeries ? (
                <Link
                  to={`/pipeline/series/${encodeURIComponent(linkedSeries.id)}`}
                  className="flex min-w-0 shrink items-center gap-1 rounded border border-port-border px-2 py-1 text-xs text-port-text-muted hover:border-port-accent hover:text-port-text"
                  title="Open the series this branching narrative is linked to"
                >
                  <WorkflowIcon size={12} className="shrink-0" />
                  <span className="truncate max-w-[5rem] sm:max-w-[12rem]">{linkedSeries.name || 'Untitled series'}</span>
                </Link>
              ) : null}
              <div className="flex shrink-0 items-center gap-2">
                <div className="hidden items-center gap-2 sm:flex">
                  {headerActions.map((action) => (
                    <button
                      key={action.id}
                      type="button"
                      onClick={action.onSelect}
                      aria-label={action.label}
                      title={action.hint || action.label}
                      className={headerActionClass}
                    >
                      <action.icon size={13} /> {action.short || action.label}
                    </button>
                  ))}
                </div>
                <AddToThreadButton kind="fableloom" id={loom.id} label={loom.name} size="sm" />
                <OverflowMenu label="Story actions" items={headerActions} className="sm:hidden" />
                {episode && (
                  <button
                    type="button"
                    onClick={() => setPlayOpen(true)}
                    aria-label="Play"
                    title="Play this episode"
                    className={headerPlayClass}
                  >
                    <BookOpenText size={13} /> Play
                  </button>
                )}
              </div>
            </>
          }
        />
        <div className="border-b border-port-border px-3 py-1.5 sm:px-4 flex items-center gap-1.5 sm:gap-2 flex-wrap">
          <TabPills
            variant="pills"
            size="sm"
            ariaLabel="Series and episodes"
            mobileCompact
            mobileSelectId="fableloom-series-episode"
            controlsIdPrefix="loom-episode-panel"
            mobileSelectClassName="sm:hidden min-w-0 flex-1"
            tabs={[
              { id: 'plan', label: 'Series plan' },
              ...loom.episodes.map((e) => ({ id: e.id, label: `${e.number}. ${e.title || 'Untitled'}` })),
            ]}
            activeTab={seriesPlanOpen ? 'plan' : episodeId}
            onChange={(id) => navigate(episodePath(id))}
          />
          <button
            type="button"
            onClick={handleAddEpisode}
            aria-label="Add episode"
            title="Add episode"
            className="flex min-h-[36px] shrink-0 items-center rounded-full border border-dashed border-port-border px-3 text-xs text-port-text-muted hover:border-port-accent hover:text-port-accent"
          >
            <Plus size={13} aria-hidden="true" /><span className="ml-1 hidden sm:inline">Episode</span>
          </button>
          {episode && (
            <TabPills
              variant="pills"
              size="xs"
              ariaLabel="Episode view"
              controlsIdPrefix="loom-view-panel"
              tabs={[
                { id: 'graph', label: 'Graph', icon: Waypoints },
                { id: 'outline', label: 'Outline', icon: ListTree },
                { id: 'board', label: 'Board', icon: LayoutGrid },
              ]}
              activeTab={outlineOpen ? 'outline' : boardOpen ? 'board' : 'graph'}
              onChange={(id) => navigate(id === 'graph' ? episodePath(episode.id) : `${episodePath(episode.id)}/${id}`)}
            />
          )}
        </div>
      </div>

      <TabPanel prefix="loom-episode-panel" tabId={seriesPlanOpen ? 'plan' : episodeId} isolate={seriesPlanOpen || !episode} className="contents">
      {seriesPlanOpen ? (
        <Suspense fallback={<PageSkeleton label="Loading series plan" sidebar={false} />}><LoomSeriesPlan loom={loom} universe={linkedUniverse} onLoomUpdate={applyLoomUpdate} /></Suspense>
      ) : !episode ? (
        <div className="flex-1 grid place-items-center p-8 text-center">
          <div>
            <Waypoints size={32} className="mx-auto text-port-text-muted mb-3" />
            <p className="text-sm text-port-text-muted mb-3">
              No episodes yet — add one, then weave its scene graph with AI or build it by hand.
            </p>
            <button
              type="button"
              onClick={handleAddEpisode}
              className="port-btn port-btn-primary"
            >
              Add the first episode
            </button>
          </div>
        </div>
      ) : (
      <TabPanel prefix="loom-view-panel" tabId={outlineOpen ? 'outline' : boardOpen ? 'board' : 'graph'} resetKey={`${episode.id}:${outlineOpen ? 'outline' : boardOpen ? 'board' : 'graph'}`} className="contents">
      {boardOpen ? (
        <LoomBoard
          loomId={loomId}
          episode={episode}
          aspectRatio={asFableLoomRenderSettings(loom.renderSettings).aspectRatio}
          via={via}
          onPick={(transitionId) => setSearchParams((prev) => {
            const next = new URLSearchParams(prev);
            next.set('via', fableLoomBoardPick(episode, via, transitionId).join(','));
            return next;
          }, { replace: true })}
          onOpenNode={(id) => navigate(episodePath(episode.id, id))}
        />
      ) : outlineOpen ? (
        <LoomEpisodeOutline
          loom={loom}
          episode={episode}
          onSelectNode={(id) => navigate(episodePath(episode.id, id))}
        />
      ) : (
        // Stacked (phone) split: the graph takes whatever the validation rail
        // doesn't. The rail is capped as a PERCENTAGE OF THIS PANE, never in
        // `vh` — the page is `overflow-hidden` under the app chrome, so viewport
        // units ignored the header and pushed the rail's content off-screen
        // (the graph claimed 55vh while only ~70vh was left to split).
        <div className="relative flex-1 min-h-0 flex flex-col lg:flex-row">
          <section className="relative min-h-0 min-w-0 flex-1">
            {episode.nodes.length ? (
              <LoomCanvas
                episode={episode}
                selectedNodeId={nodeId || null}
                onSelectNode={selectNode}
                onMoveNode={handleMoveNode}
                orientation={graphOrientation}
                mediaJobs={mediaJobs}
                onGenerateImage={queueSceneImage}
                onGenerateVideo={queueSceneVideo}
                imageProvider={imageProvider}
                clipLabel={clipLabel}
                videoProvider={videoProvider}
                onAutomateFalVideo={automateFalSceneVideo}
                generationDisabled={styleContextLoading || styleContextUnavailable || mediaWorkflowBlocked}
                generationDisabledReason={mediaGenerationDisabledReason}
              />
            ) : (
              <div className="h-full grid place-items-center p-8 text-center">
                <div>
                  <p className="text-sm text-port-text-muted mb-3">
                    This episode has no scenes yet.
                  </p>
                  <div className="flex items-center justify-center gap-2">
                    <button
                      type="button"
                      onClick={() => setSetupOpen(true)}
                      className="port-btn port-btn-primary flex gap-1.5"
                    >
                      <Sparkles size={14} /> Weave with AI
                    </button>
                    <button
                      type="button"
                      onClick={handleAddNode}
                      className="px-3 py-2 rounded border border-port-border text-sm hover:border-port-accent"
                    >
                      Add a scene by hand
                    </button>
                  </div>
                </div>
              </div>
            )}
          </section>
          {node && (
            <button
              ref={sceneSheetBackdropRef}
              type="button"
              tabIndex={-1}
              aria-label="Return to graph"
              onClick={clearNodeSelection}
              className="absolute inset-0 z-10 bg-black/45 lg:hidden"
            />
          )}
          <aside
            ref={sceneSheetRef}
            role={sceneSheetOpen ? 'dialog' : undefined}
            aria-modal={sceneSheetOpen || undefined}
            data-testid={node ? 'scene-details-sheet' : 'loom-validation-rail'}
            aria-label={node ? `${node.title || 'Scene'} details` : 'Episode validation'}
            className={node
              ? 'absolute inset-x-0 bottom-0 z-20 flex h-[calc(100%_-_0.75rem)] flex-col overflow-hidden rounded-t-2xl border border-b-0 border-port-border bg-port-card shadow-2xl motion-safe:animate-in motion-safe:slide-in-from-bottom-4 motion-safe:duration-200 lg:static lg:h-auto lg:w-[380px] 2xl:w-[420px] lg:shrink-0 lg:rounded-none lg:border-y-0 lg:border-r-0 lg:border-l'
              : 'flex max-h-[45%] flex-col overflow-hidden border-t border-port-border lg:max-h-none lg:w-[380px] 2xl:w-[420px] lg:shrink-0 lg:border-t-0 lg:border-l'}
          >
            {node && (
              <div className="relative flex min-h-[4.5rem] shrink-0 items-center justify-center border-b border-port-border px-4 py-3 lg:hidden">
                <span className="h-1 w-10 rounded-full bg-port-border" aria-hidden="true" />
                <button
                  ref={sceneSheetCloseRef}
                  type="button"
                  onClick={clearNodeSelection}
                  aria-label="Close scene details"
                  className="absolute right-3 top-1/2 flex min-h-[56px] min-w-[56px] -translate-y-1/2 items-center justify-center rounded-xl text-port-text-muted hover:bg-port-border/50 hover:text-port-text"
                >
                  <X size={24} />
                </button>
              </div>
            )}
            <div className="min-h-0 flex-1 overflow-y-auto">
              {node ? (
                <LoomNodeEditor
                  key={node.id}
                  loom={loom}
                  episode={episode}
                  node={node}
                  universe={linkedUniverse}
                  onLoomUpdate={applyLoomUpdate}
                  onClearSelection={clearNodeSelection}
                  mediaJobs={mediaJobs[node.id]}
                  onGenerateImage={queueSceneImage}
                  onGenerateVideo={queueSceneVideo}
                  imageProvider={imageProvider}
                  clipLabel={clipLabel}
                  onAutomateFalVideo={automateFalSceneVideo}
                  onCancelFalVideo={cancelFalSceneVideo}
                  generationDisabled={styleContextLoading || styleContextUnavailable || mediaWorkflowBlocked}
                  generationDisabledReason={mediaGenerationDisabledReason}
                  onMakeStart={node.id !== episode.startNodeId ? async () => {
                    const updated = await updateLoomEpisode(loomId, episode.id, { startNodeId: node.id })
                      .catch(() => null);
                    if (updated) applyLoomUpdate(updated);
                  } : null}
                />
              ) : (
                <LoomValidationPanel
                  loom={loom}
                  episode={episode}
                  onSelectNode={selectNode}
                  onOpenSettings={() => setSettingsOpen(true)}
                  onOpenSeriesPlan={(section) => navigate(
                    `${episodePath('plan')}${section ? `?section=${encodeURIComponent(section)}` : ''}`,
                  )}
                  onOpenEpisodeSetup={() => setSetupOpen(true)}
                  onOpenPlay={() => setPlayOpen(true)}
                  onLoomUpdate={applyLoomUpdate}
                />
              )}
            </div>
          </aside>
        </div>
      )}
      </TabPanel>
      )}
      </TabPanel>

      {episode && (
        <EpisodeSetupDrawer
          key={episode.id}
          open={setupOpen}
          onClose={() => setSetupOpen(false)}
          loom={loom}
          episode={episode}
          onLoomUpdate={applyLoomUpdate}
          onFeedbackStarted={() => handleRewritten({ refetch: false })}
          onDeleted={() => {
            setSetupOpen(false);
            navigate(basePath);
          }}
        />
      )}

      {imageComposer && episode && imageComposer.loomId === loom.id && imageComposer.episodeId === episode.id && (
        <Suspense fallback={null}><LoomImageComposer
          key={`${loom.id}:${episode.id}:${imageComposer.node.id}`}
          loom={loom} episode={episode}
          node={{ ...(episode.nodes.find(item => item.id === imageComposer.node.id) || imageComposer.node), imagePrompt: imageComposer.node.imagePrompt }}
          universe={linkedUniverse} series={linkedSeries} backend={imageBackend} provider={imageProvider}
          onRender={submitSceneImage} onClose={() => setImageComposer(null)}
          disabled={mediaWorkflowBlocked || styleContextLoading || styleContextUnavailable}
          disabledReason={mediaGenerationDisabledReason}
        /></Suspense>
      )}

      {exportMountedFor === loom?.id && loom && <Suspense fallback={null}><LoomExportModal key={loom.id} loom={loom} open={exportOpen} onClose={() => setExportOpen(false)} /></Suspense>}

      {settingsOpen && <Suspense fallback={null}><LoomSettingsDrawer
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        loom={loom}
        universe={linkedUniverse}
        onLoomUpdate={applyLoomUpdate}
        onRewritten={handleRewritten}
        episodeId={seriesPlanOpen ? null : episodeId}
      /></Suspense>}

      {episode && (
        <Modal
          open={playOpen}
          onClose={() => setPlayOpen(false)}
          size="none"
          align="none"
          usePortal
          zIndexClassName="z-[100]"
          backdropClassName="bg-black"
          panelClassName="h-[100dvh] w-full overflow-hidden bg-black"
          ariaLabel={`${loom.name} player`}
        >
          <Suspense fallback={null}><LoomPlayPanel loom={loom} episode={episode} onClose={() => setPlayOpen(false)} /></Suspense>
        </Modal>
      )}

    </div>
  );
}

const toEpisodeForm = (episode) => ({
  title: episode.title || '', synopsis: episode.synopsis || '', guidance: '',
});

/**
 * Episode setup drawer — title/synopsis (the weave inputs), the AI weave
 * controls, and episode deletion.
 */
function EpisodeSetupDrawer({ open, onClose, loom, episode, onLoomUpdate, onFeedbackStarted, onDeleted }) {
  // Guidance is episode-local scratch input, never on the record: carrying it into
  // the next episode can contradict that episode's graph.
  const [form, setForm, settle] = useRecordForm(episode.id, toEpisodeForm(episode));
  // The weave reads server-side state (title/synopsis), so it gates on
  // in-flight meta saves per the client save-gating convention.
  const [metaSaving, setMetaSaving] = useState(0);
  const [feedbackRunning, setFeedbackRunning] = useState(false);
  const { run: aiRun, begin: beginAiRun, fail: failAiRun } = useFableLoomAiRun();
  const del = useConfirmDelete();
  const expansionConfirm = useConfirmDelete();
  const expansionRouteRef = useRef({});
  const hasScenes = episode.nodes.length > 0;

  const saveMeta = async (key) => {
    if (form[key] === (episode[key] || '')) return;
    setMetaSaving((n) => n + 1);
    await updateLoomEpisode(loom.id, episode.id, { [key]: form[key] }, { silent: true })
      .then((updated) => {
        const saved = updated?.episodes?.find((e) => e.id === episode.id);
        if (saved) settle({ [key]: form[key] }, toEpisodeForm(saved));
        onLoomUpdate(updated);
      })
      .catch((err) => toast.error(`Save failed: ${err.message}`));
    setMetaSaving((n) => n - 1);
  };

  const [runWeave, weaving] = useAsyncAction(async () => {
    const operationId = beginAiRun();
    const result = await weaveLoomEpisode(loom.id, episode.id, {
      ...expansionRouteRef.current,
      guidance: form.guidance,
      replace: hasScenes,
      expandFromOutline: true,
      operationId,
    }, { silent: true }).catch((error) => {
      failAiRun(error.message);
      throw error;
    });
    onLoomUpdate(result.loom);
    toast.success('Episode woven');
    onClose();
  }, { errorMessage: 'Weave failed' });

  const requestWeave = (route = {}) => {
    expansionRouteRef.current = route;
    if (hasScenes) {
      expansionConfirm.requestDelete(episode.id);
      return;
    }
    runWeave();
  };

  const handleDelete = async () => {
    const updated = await deleteLoomEpisode(loom.id, episode.id).catch(() => null);
    if (updated) {
      onLoomUpdate(updated);
      onDeleted();
    }
  };

  return (
    <Drawer open={open} onClose={onClose} title="Episode setup" subtitle={`${loom.name} — episode ${episode.number}`} size="sm">
      <div className="space-y-4">
        <FormField label="Title" labelClassName={labelClass}>
          <input
            className={fieldClass}
            value={form.title}
            onChange={(e) => setForm((p) => ({ ...p, title: e.target.value }))}
            onBlur={() => saveMeta('title')}
          />
        </FormField>
        <FormField label="Synopsis (feeds the weave)" labelClassName={labelClass}>
          <textarea
            rows={4}
            className={fieldClass}
            placeholder="What this episode is about — setup, stakes, tone"
            value={form.synopsis}
            onChange={(e) => setForm((p) => ({ ...p, synopsis: e.target.value }))}
            onBlur={() => saveMeta('synopsis')}
          />
        </FormField>

        <div className="border-t border-port-border pt-4 space-y-3">
          <h2 className="text-sm font-semibold flex items-center gap-1.5">
            <Sparkles size={14} className="text-port-accent" /> Expand the episode
          </h2>
          <FormField label="Guidance (optional)" labelClassName={labelClass}>
            <textarea
              rows={2}
              className={fieldClass}
              placeholder="e.g. lean into dread; one ending must be hopeful"
              value={form.guidance}
              onChange={(e) => setForm((p) => ({ ...p, guidance: e.target.value }))}
            />
          </FormField>
          <p className="text-xs text-port-text-muted">
            Start with the beat outline below, review the whole arc, then expand it into one-camera-cut teleplay scenes.
          </p>
          <Suspense fallback={null}><LoomEpisodeOutlinePlanner
            open={open}
            loom={loom}
            episode={episode}
            guidance={form.guidance}
            disabled={metaSaving > 0 || feedbackRunning || weaving}
            onLoomUpdate={onLoomUpdate}
            onExpand={requestWeave}
            expanding={weaving}
          /></Suspense>
          {expansionConfirm.isConfirming(episode.id) && (
            <ConfirmButtonPair
              prompt={`Replace ${episode.nodes.length} existing scene${episode.nodes.length === 1 ? '' : 's'} and remove their rendered stills and video clips?`}
              confirmText="Replace scenes"
              tone="error"
              ariaLabel="Confirm replacing episode scenes"
              onConfirm={() => expansionConfirm.confirmDelete(runWeave)}
              onCancel={expansionConfirm.cancelDelete}
              largeTouchTargets
            />
          )}
          {hasScenes && (
            <p className="text-xs text-port-warning">
              Expansion replaces this episode's {episode.nodes.length} existing scene{episode.nodes.length === 1 ? '' : 's'} and drops their rendered stills and video clips.
            </p>
          )}
          <LoomAiRunStatus run={aiRun} />
        </div>

        <LoomEpisodeFeedback
          open={open}
          loom={loom}
          episode={episode}
          onLoomUpdate={onLoomUpdate}
          onFeedbackStarted={onFeedbackStarted}
          disabled={metaSaving > 0}
          onRunningChange={setFeedbackRunning}
        />

        <div className="border-t border-port-border pt-4">
          {del.isConfirming(episode.id) ? (
            <ConfirmButtonPair
              prompt="Delete episode?"
              onConfirm={handleDelete}
              onCancel={del.cancelDelete}
            />
          ) : (
            <button
              type="button"
              onClick={() => del.requestDelete(episode.id)}
              className="flex items-center gap-1.5 text-xs text-port-text-muted hover:text-port-error"
            >
              <Trash2 size={13} /> Delete this episode
            </button>
          )}
        </div>
      </div>
    </Drawer>
  );
}
