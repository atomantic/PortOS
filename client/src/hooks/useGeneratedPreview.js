/**
 * One OS-isolated generated-preview session.
 *
 * Emits `generated-preview:open` for `request` and returns inert JPEG frames, seek/command functions,
 * and recording save status. Reconnect opens a fresh session with the current controls and playhead;
 * idle/capacity closure returns `status: 'idle'` until the viewer calls `resume()`. Film-look and
 * title-card `controls` ride the open and later commands. A revision change reopens; a control change
 * does not. Unsupported hosts surface `status: 'unavailable'` and never fall back to an iframe.
 * `pageError` is what the running page last reported as broken; the preview keeps going. Use
 * when: Music-video composition, code-video, and code-animation previews.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { uuidv4 } from '../lib/uuid.js';
import socket from '../services/socket';
import { subscribeSocketEvent } from './useSocketEvent';
import useMounted from './useMounted.js';

const EMPTY = {
  status: 'idle',
  sessionId: null,
  reason: '',
  durationSec: 0,
  fps: 24,
  width: 0,
  height: 0,
  frameUrl: '',
  // Song time of the exact/fallback frame on screen (null when unknown). A
  // playing fallback frame trails the audio clock by a server round trip.
  frameTime: null,
  ready: false,
  audioStatus: 'none',
  pageError: '',
  lastEvent: null,
  recording: null,
  playback: false,
  playbackReason: '',
  playbackFallback: null,
  playbackResync: 0,
  playbackResyncReason: '',
  unsupportedEffects: [],
};

const PRESENTATION_MAX_PENDING = 2;
const PRESENTATION_MAX_AGE_MS = 100;

const newRequestId = () => uuidv4();

const decode = (chunk) => {
  const binary = atob(chunk);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
};

/**
 * One isolated generated-preview session. The server renders the page and
 * pushes JPEG frames; this hook never mounts the generated document.
 * `request` is the reopen key. `controls` (film look, title card) ride the
 * open and later commands, so a slider move does not relaunch the worker.
 */
export default function useGeneratedPreview({ active, request, controls = null, onCanvasLens }) {
  const mounted = useMounted();
  const pending = useRef(null);
  const openRef = useRef(null);
  const lastSeek = useRef(null);
  const frameUrl = useRef('');
  const imageRef = useRef(null);
  const decodedUrl = useRef('');
  const frameUrls = useRef(new Map());
  const presentation = useRef({ lease: 0, current: null, queue: [], blocked: true, task: 0, raf: 0, deadline: 0 });
  const controlsRef = useRef(controls);
  controlsRef.current = controls;
  const [state, setState] = useState(EMPTY);
  const requestKey = active && request ? JSON.stringify(request) : '';
  const resume = useCallback(() => openRef.current?.(true), []);

  const retireUrls = useCallback(() => {
    const image = imageRef.current;
    const retained = new Set([frameUrl.current, decodedUrl.current, image?.getAttribute('src'), image?.currentSrc]);
    for (const [url, entry] of frameUrls.current) {
      if (entry.retired && !retained.has(url)) {
        URL.revokeObjectURL(url);
        frameUrls.current.delete(url);
      }
    }
  }, []);

  // `shown` is state that must land with the picture, such as its song time.
  const commitFrame = useCallback((entry, shown = null) => {
    const previous = frameUrls.current.get(frameUrl.current);
    if (previous && previous !== entry) previous.retired = true;
    entry.retired = false;
    frameUrl.current = entry.url;
    retireUrls();
    const show = () => {
      entry.loader = null;
      if (mounted.current && frameUrl.current === entry.url) setState((prev) => ({ ...prev, ...shown, frameUrl: entry.url }));
    };
    // WebKit paints an <img> empty between a src change and the new picture's
    // decode, so every frame flashed the container through (#15616). Decode
    // off screen first: the visible element then only receives a picture this
    // document already holds, and that swap is immediate. `entry.loader`
    // keeps the decoded picture alive until then.
    const loader = typeof Image === 'function' ? new Image() : null;
    if (typeof loader?.decode !== 'function') { show(); return; }
    entry.loader = loader;
    loader.src = entry.url;
    // A failed decode still reaches the visible element, whose load path reports it.
    loader.decode().then(show, show);
  }, [mounted, retireUrls]);

  const cancelPresentation = useCallback(() => {
    const viewer = presentation.current;
    viewer.lease += 1;
    viewer.blocked = true;
    clearTimeout(viewer.task);
    clearTimeout(viewer.deadline);
    cancelAnimationFrame(viewer.raf);
    viewer.task = 0;
    viewer.raf = 0;
    viewer.deadline = 0;
    for (const entry of [viewer.current, ...viewer.queue]) {
      if (entry) entry.retired = true;
    }
    // A desired src is not yet a known decoded picture. Cancel its browser
    // selection too, so a late decode cannot reveal a canceled playing frame.
    if (viewer.current?.url === frameUrl.current && frameUrl.current !== decodedUrl.current) {
      frameUrl.current = decodedUrl.current;
      const image = imageRef.current;
      // The canceled frame may still be decoding off screen; reassigning the
      // picture already shown would only restart its load.
      if (image) {
        if (!decodedUrl.current) image.removeAttribute('src');
        else if (image.src !== decodedUrl.current) image.src = decodedUrl.current;
      }
      if (mounted.current) setState((prev) => ({ ...prev, frameUrl: frameUrl.current }));
    }
    viewer.current = null;
    viewer.queue = [];
    retireUrls();
  }, [mounted, retireUrls]);

  const cancelPlayback = useCallback((current = pending.current) => {
    cancelPresentation();
    if (!current) return;
    current.epoch += 1;
    current.mode = 'exact';
    current.receivedSequence = -1;
    current.presentedSequence = -1;
    for (const finish of current.responses.values()) finish(null);
    current.responses.clear();
  }, [cancelPresentation]);

  const failPresentation = useCallback((message, cause, entry) => {
    const current = pending.current;
    if (!mounted.current || !current || current.terminalError) return;
    current.terminalError = true;
    current.hasError = true;
    const elapsed = entry ? Math.min(60000, Math.max(0, Math.round(performance.now() - entry.received))) : null;
    console.error(`❌ Generated preview ${cause} (pending=${presentation.current.queue.length}${elapsed === null ? '' : `, ageMs=${elapsed}`})`);
    cancelPlayback(current);
    setState((prev) => ({ ...prev, status: 'error', ready: false, reason: message }));
    if (socket.connected) socket.emit('generated-preview:close', { requestId: current.requestId, sessionId: current.sessionId });
  }, [cancelPlayback, mounted]);

  const liveFrame = useCallback((entry) => {
    const current = pending.current;
    return mounted.current && current === entry.owner && !current.terminalError
      && entry.requestId === current.requestId && entry.sessionId === current.sessionId
      && entry.epoch === current.epoch && current.mode === 'playing'
      && entry.lease === presentation.current.lease && !presentation.current.blocked;
  }, [mounted]);

  const checkFrameAge = useCallback((entry) => {
    if (performance.now() - entry.received < PRESENTATION_MAX_AGE_MS) return true;
    failPresentation('Preview presentation fell behind. Retry the preview.', 'presentation-deadline', entry);
    return false;
  }, [failPresentation]);

  const watchPresentation = useCallback(() => {
    const viewer = presentation.current;
    clearTimeout(viewer.deadline);
    viewer.deadline = 0;
    const oldest = viewer.current && !viewer.current.acknowledged ? viewer.current : viewer.queue[0];
    if (!oldest || !liveFrame(oldest)) return;
    const watch = () => {
      if (!liveFrame(oldest)) return;
      const remaining = PRESENTATION_MAX_AGE_MS - (performance.now() - oldest.received);
      if (remaining <= 0) { failPresentation('Preview presentation fell behind. Retry the preview.', 'presentation-deadline', oldest); return; }
      viewer.deadline = setTimeout(watch, remaining);
    };
    watch();
  }, [failPresentation, liveFrame]);

  const promoteFrame = useCallback(() => {
    const viewer = presentation.current;
    if (viewer.task || !viewer.current || viewer.current.published && !viewer.current.acknowledged) return;
    const lease = viewer.lease;
    // A task runs after the ENTIRE acknowledgement RAF batch. Never clear
    // current in the RAF: an arriving socket frame must not bypass this task.
    viewer.task = setTimeout(() => {
      viewer.task = 0;
      if (lease !== viewer.lease || viewer.blocked || !mounted.current) return;
      const previous = viewer.current;
      const next = previous.published ? viewer.queue[0] : previous;
      if (!next || !liveFrame(next) || !checkFrameAge(next)) return;
      if (previous.published) {
        const image = imageRef.current;
        if (!previous.acknowledged || !image?.isConnected || image.src !== previous.url || (image.currentSrc && image.currentSrc !== previous.url)) return;
        viewer.queue.shift();
      }
      viewer.current = next;
      next.published = true;
      commitFrame(next);
      watchPresentation();
    }, 0);
  }, [checkFrameAge, commitFrame, liveFrame, mounted, watchPresentation]);

  const onFrameLoad = useCallback((event) => {
    const image = event.currentTarget;
    const url = image.currentSrc || image.src;
    const entry = frameUrls.current.get(url);
    if (!entry || entry.decoding || entry.decoded || frameUrl.current !== url || !image.naturalWidth) return;
    entry.decoding = true;
    Promise.resolve().then(() => image.decode()).then(() => {
      entry.decoding = false;
      if (!mounted.current || imageRef.current !== image || !image.isConnected || frameUrl.current !== url || image.src !== url || (image.currentSrc && image.currentSrc !== url)
        || entry.lease !== presentation.current.lease || pending.current !== entry.owner || entry.owner.terminalError
        || entry.native && !liveFrame(entry)) { retireUrls(); return; }
      if (entry.native && !checkFrameAge(entry)) return;
      entry.decoded = true;
      decodedUrl.current = url;
      retireUrls();
      if (!entry.native) return;
      const viewer = presentation.current;
      viewer.raf = requestAnimationFrame(() => {
        viewer.raf = 0;
        if (!liveFrame(entry) || viewer.current !== entry || imageRef.current !== image || !image.isConnected || image.src !== url || (image.currentSrc && image.currentSrc !== url) || !checkFrameAge(entry)) return;
        entry.acknowledged = true;
        entry.owner.presentedSequence = entry.sequence;
        watchPresentation();
        promoteFrame();
      });
    }).catch(() => {
      entry.decoding = false;
      if (entry.native && liveFrame(entry)) failPresentation('Preview image could not be decoded. Retry the preview.', 'image-decode', entry);
      else retireUrls();
    });
  }, [checkFrameAge, failPresentation, liveFrame, mounted, promoteFrame, retireUrls, watchPresentation]);

  const captureFrame = useCallback(() => {
    const image = imageRef.current;
    const entry = frameUrls.current.get(decodedUrl.current);
    return image?.isConnected && image.naturalWidth && entry?.decoded
      && image.src === entry.url && (!image.currentSrc || image.currentSrc === entry.url)
      ? fetch(entry.url).then((response) => response.blob()) : Promise.resolve(null);
  }, []);

  const seek = useCallback((t, { playing = false } = {}) => {
    const current = pending.current;
    const continuing = playing && current?.mode === 'legacy-playing';
    if (!continuing) cancelPlayback(current);
    lastSeek.current = { t, playing };
    if (!socket.connected || !current?.sessionId) return;
    current.generation += 1;
    if (playing) {
      if (!continuing) {
        current.generationFloor = current.generation;
        current.completedGeneration = current.generation - 1;
      }
      current.mode = 'legacy-playing';
    } else current.seekTimes.clear();
    current.seekTimes.set(current.generation, t);
    socket.emit('generated-preview:seek', {
      requestId: current.requestId,
      sessionId: current.sessionId,
      generation: current.generation,
      t,
      playing,
    });
  }, [cancelPlayback]);

  const command = useCallback((action, extra = {}) => {
    const current = pending.current;
    if (!socket.connected || !current?.sessionId) return;
    if (action === 'film-look' || action === 'title-card') cancelPresentation();
    socket.emit('generated-preview:command', {
      requestId: current.requestId,
      sessionId: current.sessionId,
      generation: current.generation,
      action,
      ...extra,
    });
  }, [cancelPresentation]);

  const preparePlayback = useCallback(async (t) => {
    const current = pending.current;
    if (!socket.connected || !current?.playback) return false;
    cancelPlayback(current);
    const epoch = current.epoch;
    current.mode = 'preparing';
    const live = () => mounted.current && socket.connected && pending.current === current && current.epoch === epoch;
    const exchange = (key, payload, timeoutMs) => new Promise((resolve) => {
      const finish = (reply) => {
        clearTimeout(timer);
        current.responses.delete(key);
        resolve(reply);
      };
      const timer = setTimeout(() => finish(null), timeoutMs);
      current.responses.set(key, finish);
      if (live()) socket.emit('generated-preview:playback', {
        requestId: current.requestId, sessionId: current.sessionId, ...payload,
      });
      else finish(null);
    });
    if (current.offset === null) {
      const samples = [];
      for (let i = 0; i < 3 && live(); i += 1) {
        const clientTime = performance.now();
        const probeId = current.probeId++;
        const reply = await exchange(probeId, { action: 'clock', probeId, clientTime }, 1000);
        const received = performance.now();
        if (reply && reply.clientTime === clientTime && Number.isFinite(reply.workerTime)) {
          samples.push({ uncertainty: (received - clientTime) / 2, offset: reply.workerTime - (clientTime + received) / 2 });
        }
      }
      if (!live()) return null;
      samples.sort((a, b) => a.uncertainty - b.uncertainty);
      if (!samples.length || samples[0].uncertainty > 50) {
        current.mode = 'exact';
        current.playback = false;
        setState((prev) => ({ ...prev, playback: false, playbackReason: 'Native playback clock could not be synchronized; using exact frame playback.' }));
        return false;
      }
      current.offset = samples[0].offset;
    }
    const sequence = ++current.sequence;
    const reply = await exchange(`prepare-${epoch}-${sequence}`, {
      action: 'prepare', epoch, sequence, t, generation: current.generation,
    }, 10000);
    if (!live()) return null;
    if (reply?.status !== 'ready') {
      current.mode = 'exact';
      current.terminalError = true;
      current.hasError = true;
      setState((prev) => ({ ...prev, status: 'error', ready: false, reason: reply?.message || 'Native preview preparation failed. Retry the preview.' }));
      throw new Error(reply?.message || 'Native preview preparation failed.');
    }
    current.mode = 'prepared';
    return true;
  }, [cancelPlayback, mounted]);

  const playbackAnchor = useCallback((action, t) => {
    const current = pending.current;
    if (!socket.connected || !current?.playback || current.offset === null) return;
    if (action === 'play' ? current.mode !== 'prepared' : current.mode !== 'playing') return;
    current.mode = 'playing';
    if (action === 'play') presentation.current.blocked = false;
    lastSeek.current = { t, playing: false };
    socket.emit('generated-preview:playback', {
      requestId: current.requestId, sessionId: current.sessionId,
      epoch: current.epoch, sequence: ++current.sequence, action, t,
      workerTime: performance.now() + current.offset,
    });
  }, []);
  const startPlayback = useCallback((t) => playbackAnchor('play', t), [playbackAnchor]);
  const syncPlayback = useCallback((t) => playbackAnchor('sync', t), [playbackAnchor]);
  const pausePlayback = useCallback((t) => seek(t), [seek]);

  useEffect(() => {
    lastSeek.current = null;
    const retireSession = () => {
      cancelPlayback();
      pending.current = null;
      // An exact frame may finish decoding across an in-session seek. Once
      // its session ends, only the already visible picture may survive it.
      const desired = frameUrls.current.get(frameUrl.current);
      if (desired?.loader) {
        desired.retired = true;
        frameUrl.current = imageRef.current?.getAttribute('src') || decodedUrl.current;
        retireUrls();
      }
    };
    if (!requestKey) {
      const current = pending.current;
      retireSession();
      if (current && socket.connected) {
        socket.emit('generated-preview:close', {
          requestId: current.requestId,
          ...(current.sessionId ? { sessionId: current.sessionId } : {}),
        });
      }
      if (mounted.current) setState(EMPTY);
      return undefined;
    }
    let requestId = null;
    let stoppedStatus = null;
    // Sessions belong to one socket connection. Never buffer an open/command
    // while offline: the server has already destroyed the previous session.
    const open = (retry = false) => {
      if (!socket.connected) return;
      if (retry && pending.current) {
        const previous = pending.current;
        retireSession();
        socket.emit('generated-preview:close', { requestId: previous.requestId, ...(previous.sessionId ? { sessionId: previous.sessionId } : {}) });
      }
      if (pending.current) return;
      stoppedStatus = null;
      requestId = newRequestId();
      const openControls = { look: controlsRef.current?.look ?? null, card: controlsRef.current?.card ?? null };
      pending.current = { requestId, sessionId: null, generation: 0, generationFloor: 0, completedGeneration: -1, controls: openControls, epoch: 0, sequence: 0, probeId: 0, receivedSequence: -1, presentedSequence: -1, mode: 'exact', offset: null, playback: false, responses: new Map(), seekTimes: new Map() };
      if (mounted.current) setState((prev) => ({ ...prev, status: 'opening', sessionId: null, ready: false, reason: '', pageError: '', lastEvent: null, playback: false, playbackReason: '' }));
      socket.emit('generated-preview:open', {
        requestId,
        ...request,
        look: openControls.look,
        card: openControls.card,
      });
    };
    const onDisconnect = () => {
      retireSession();
      // A save in flight reports to the lost connection; Media History still gets it.
      if (mounted.current) setState((prev) => ({ ...prev, status: 'disconnected', sessionId: null, ready: false, lastEvent: null, recording: null }));
    };
    const onConnect = () => {
      if (!stoppedStatus) open();
      else if (mounted.current) setState((prev) => ({ ...prev, status: stoppedStatus, ready: false }));
    };
    const mine = (payload) => payload?.requestId === requestId && pending.current?.requestId === requestId;

    const onOpened = (payload) => {
      if (!mine(payload)) return;
      stoppedStatus = null;
      const capable = request.kind === 'music-video' && !request.lyrics && payload.playback?.version === 1;
      Object.assign(pending.current, { sessionId: payload.sessionId, playback: capable, capable });
      if (!mounted.current) return;
      setState((prev) => ({
        ...prev,
        status: 'ready',
        sessionId: payload.sessionId,
        ready: true,
        reason: '',
        durationSec: Number(payload.durationSec) || 0,
        fps: Number(payload.fps) || 24,
        width: Number(payload.width) || 0,
        height: Number(payload.height) || 0,
        audioStatus: payload.audio || 'none',
        playback: capable,
        playbackFallback: !capable && payload.playbackFallback && typeof payload.playbackFallback.reason === 'string'
          ? { reason: payload.playbackFallback.reason, upgradable: payload.playbackFallback.upgradable === true,
            ...(typeof payload.playbackFallback.file === 'string' ? { file: payload.playbackFallback.file } : {}) } : null,
        unsupportedEffects: Array.isArray(payload.unsupportedEffects) ? payload.unsupportedEffects : [],
      }));
      // A reconnect opens at time zero; restore the current scrub/playhead
      // position using the new session, including seeks made while offline.
      if (lastSeek.current) seek(lastSeek.current.t, lastSeek.current);
    };
    const onFrame = (payload) => {
      if (!mine(payload) || !payload.data) return;
      if (pending.current.sessionId && payload.sessionId && payload.sessionId !== pending.current.sessionId) return;
      const current = pending.current;
      if (current.terminalError) return;
      let frameTime = null;
      if (payload.playbackEpoch !== undefined) {
        if (presentation.current.blocked || current.mode !== 'playing' || payload.playbackEpoch !== current.epoch || !Number.isInteger(payload.sequence) || payload.sequence <= current.receivedSequence) return;
        current.receivedSequence = payload.sequence;
      } else if (current.capable) {
        if (current.mode === 'legacy-playing') {
          // A completed frame can trail newer playing requests. Display it
          // once, in order, but never cross a pause/scrub/new-play boundary.
          if (!Number.isInteger(payload.generation) || payload.generation < current.generationFloor || payload.generation > current.generation || payload.generation <= current.completedGeneration) return;
          current.completedGeneration = payload.generation;
        } else if (current.mode !== 'exact' || payload.generation !== current.generation) return;
        frameTime = current.seekTimes.get(payload.generation) ?? null;
        for (const generation of current.seekTimes.keys()) if (generation < payload.generation) current.seekTimes.delete(generation);
      }
      let url = '';
      try {
        url = URL.createObjectURL(new Blob([decode(payload.data)], { type: 'image/jpeg' }));
      } catch {
        return;
      }
      const entry = { url, owner: current, requestId: current.requestId, sessionId: current.sessionId,
        epoch: current.epoch, lease: presentation.current.lease, sequence: payload.sequence,
        native: payload.playbackEpoch !== undefined, received: performance.now() };
      frameUrls.current.set(url, entry);
      if (entry.native) {
        const viewer = presentation.current;
        if (!viewer.current) viewer.current = entry;
        else if (viewer.queue.length < PRESENTATION_MAX_PENDING) viewer.queue.push(entry);
        else {
          entry.retired = true;
          failPresentation('Preview presentation queue is full. Retry the preview.', 'presentation-queue-full', entry);
          return;
        }
        promoteFrame();
        watchPresentation();
        return;
      }
      if (!mounted.current) { entry.retired = true; retireUrls(); return; }
      const opened = !!current.sessionId;
      if (opened) { stoppedStatus = null; current.hasError = false; }
      commitFrame(entry, { frameTime });
      if (opened) setState((prev) => ({ ...prev, status: 'ready', ready: true }));
    };
    const onUnavailable = (payload) => {
      if (!mine(payload) || !mounted.current) return;
      stoppedStatus = 'unavailable';
      cancelPlayback();
      setState((prev) => ({
        ...prev, status: 'unavailable', ready: false, reason: payload.message || 'Isolated preview is unavailable on this host.',
      }));
    };
    const onError = (payload) => {
      if (payload?.requestId && payload.requestId !== requestId) return;
      if (pending.current?.requestId !== requestId || !mounted.current) return;
      // A command/seek failure must not prevent replacing a lost session.
      // Only failures before the open handshake suppress reconnect retries.
      stoppedStatus = pending.current.sessionId ? null : 'error';
      pending.current.hasError = true;
      if (pending.current.capable) pending.current.terminalError = true;
      cancelPlayback();
      setState((prev) => ({
        ...prev, status: 'error', ready: false, reason: payload.message || 'The isolated preview could not start.',
      }));
    };
    const onPlaybackState = (payload) => {
      if (!mine(payload) || payload.sessionId !== pending.current.sessionId) return;
      const current = pending.current;
      if (payload.action === 'clock') {
        current.responses.get(payload.probeId)?.(payload);
        return;
      }
      if (payload.epoch !== current.epoch) return;
      if (payload.action === 'prepare') {
        current.responses.get(`prepare-${payload.epoch}-${payload.sequence}`)?.(payload);
      } else if (payload.status === 'resync-required') {
        cancelPlayback();
        setState((prev) => ({ ...prev, playbackResync: prev.playbackResync + 1, playbackResyncReason: payload.reason || 'clock' }));
      } else if (payload.status === 'error') {
        current.terminalError = true;
        onError({ ...payload, message: payload.message || 'Native preview playback lost synchronization. Retry the preview.' });
      }
    };
    const onEvent = (payload) => {
      if (!mine(payload) || !mounted.current) return;
      if (payload.type === 'portos-mv:canvas-lens') {
        if (payload.sessionId === pending.current.sessionId && payload.canvasLens) onCanvasLens?.(payload.canvasLens);
        return;
      }
      if (payload.type === 'error') {
        if (payload.message) setState((prev) => (prev.pageError === payload.message ? prev : { ...prev, pageError: payload.message }));
        return;
      }
      setState((prev) => ({ ...prev, lastEvent: payload }));
    };
    // The server saves a requested recording to Media History and reports
    // `saving`, then `saved` with the library video or `failed` with a reason.
    const onRecording = (payload) => {
      if (!mine(payload) || !mounted.current) return;
      if (payload.status === 'saving') setState((prev) => ({ ...prev, recording: { status: 'saving' } }));
      else if (payload.status === 'saved' && typeof payload.video?.url === 'string') {
        setState((prev) => ({ ...prev, recording: { status: 'saved', video: payload.video } }));
      } else if (payload.status === 'failed') {
        setState((prev) => ({ ...prev, recording: { status: 'failed', message: String(payload.message || 'The recording could not be saved.') } }));
      }
    };
    const onClosed = (payload) => {
      if (!pending.current?.sessionId || payload?.sessionId !== pending.current.sessionId) return;
      const failed = pending.current.hasError;
      retireSession();
      stoppedStatus = failed ? 'error' : 'idle';
      if (!mounted.current) return;
      // Idle/capacity cleanup stays effective until the viewer explicitly
      // resumes. Reopening here would keep idle renderers alive indefinitely.
      setState((prev) => ({ ...prev, status: stoppedStatus, sessionId: null, ready: false, lastEvent: null }));
    };

    const stopPreviewOpened = subscribeSocketEvent('generated-preview:opened', onOpened);
    const stopPreviewFrame = subscribeSocketEvent('generated-preview:frame', onFrame);
    const stopPlaybackState = subscribeSocketEvent('generated-preview:playback-state', onPlaybackState);
    const stopPreviewUnavailable = subscribeSocketEvent('generated-preview:unavailable', onUnavailable);
    const stopPreviewError = subscribeSocketEvent('generated-preview:error', onError);
    const stopPreviewEvent = subscribeSocketEvent('generated-preview:event', onEvent);
    const stopPreviewRecording = subscribeSocketEvent('generated-preview:recording', onRecording);
    const stopPreviewClosed = subscribeSocketEvent('generated-preview:closed', onClosed);
    const stopConnect = subscribeSocketEvent('connect', onConnect);
    const stopDisconnect = subscribeSocketEvent('disconnect', onDisconnect);
    openRef.current = open;
    if (socket.connected) open();
    else onDisconnect();
    return () => {
      stopPreviewOpened();
      stopPreviewFrame();
      stopPlaybackState();
      stopPreviewUnavailable();
      stopPreviewError();
      stopPreviewEvent();
      stopPreviewRecording();
      stopPreviewClosed();
      stopConnect();
      stopDisconnect();
      openRef.current = null;
      const current = pending.current;
      if (current?.requestId === requestId) {
        retireSession();
        if (socket.connected) {
          socket.emit('generated-preview:close', {
            requestId,
            ...(current.sessionId ? { sessionId: current.sessionId } : {}),
          });
        }
      }
    };
    // `request` is read for the payload; requestKey is its identity.
    // Dependency list is intentionally partial.
  }, [requestKey, mounted, seek, cancelPlayback, commitFrame, failPresentation, promoteFrame, retireUrls, watchPresentation, onCanvasLens]);

  // Reconcile against what this session actually received. Controls can change
  // while its open request is in flight; readiness must not mark those edits sent.
  // This effect follows session setup so a reopen never targets the old session.
  useEffect(() => {
    const current = pending.current;
    if (state.status !== 'ready' || !current?.sessionId) return;
    const next = { look: controls?.look ?? null, card: controls?.card ?? null };
    const previous = current.controls;
    current.controls = next;
    if (JSON.stringify(previous.look) !== JSON.stringify(next.look)) command('film-look', { look: next.look });
    if (JSON.stringify(previous.card) !== JSON.stringify(next.card)) command('title-card', { card: next.card });
  }, [controls, state.status, command, requestKey]);

  useEffect(() => () => {
    // StrictMode replays effects with the DOM still connected. Only actual
    // DOM retirement permits releasing its selected picture in that cleanup.
    const image = imageRef.current;
    const selected = new Set(image?.isConnected ? [image.getAttribute('src'), image.currentSrc] : []);
    for (const [url, entry] of frameUrls.current) {
      entry.retired = true;
      if (selected.has(url)) continue;
      URL.revokeObjectURL(url);
      frameUrls.current.delete(url);
    }
  }, []);

  return { ...state, seek, command, resume, preparePlayback, startPlayback, syncPlayback, pausePlayback, imageRef, onFrameLoad, captureFrame };
}
