import { useEffect, useRef, useState } from 'react';
import portraitUrl from './call-portrait.webp';
import AvatarPortrait from './AvatarPortrait';
import ConnectingPortrait from './ConnectingPortrait';
import { avatarImageSrc } from './useAvatarLibrary';
import { imageThumbnailSrc } from '../../lib/imageThumbnailSrc';
import { bindVoiceOutputVisualizer } from '../../services/voiceClient';
import { streamVoiceAvatar, streamVoiceAvatarIdle } from '../../services/apiVoiceAvatar';

const IDLE_STAGES = new Set(['idle', 'listening', 'thinking']);
const FRAME_INTERVAL_MS = 40; // 25 fps
const MAX_IDLE_QUEUE = 20;
// Recent idle frames replayed while the LLM is thinking, so the worker stays off the GPU.
const MAX_HELD_FRAMES = 50; // 2 s at 25 fps

// Forward then backward without repeating either end, so the loop has no visible jump.
const pingPong = (frames) => [...frames, ...frames.slice(1, -1).reverse()];

// A model load reads as thinking on the portrait; only the status chip tells them apart.
const normalizeIdleStage = (stage) => (stage === 'loading' ? 'thinking' : IDLE_STAGES.has(stage) ? stage : 'idle');

function decodeAndPaint(canvas, jpeg, isStillValid, onPainted) {
  const image = new Image();
  image.src = 'data:image/jpeg;base64,' + jpeg;
  return image.decode().then(() => {
    if (!isStillValid()) return;
    canvas.getContext('2d')?.drawImage(image, 0, 0, 512, 512);
    canvas.style.visibility = 'visible';
    onPainted?.();
  }).catch(() => {});
}

function animateWav(canvas, wav, { renderAfter, stopForReducedMotion, keepFrameOnStop, onStart, onPainted, onStop, onUnavailable }) {
  const abort = new AbortController();
  const frames = new Map();
  const { promise: ready, resolve: primed } = Promise.withResolvers();
  let frame;
  let latest = -1;
  let drawn = -1;
  let loading = false;
  let started = false;
  let ended = false;
  let unavailable = false;
  const onFrame = ({ index, jpeg }) => {
    if (!ended && Number.isInteger(index) && index >= 0 && index < 400 && typeof jpeg === 'string' && index > drawn) {
      frames.set(index, jpeg);
      latest = index;
      primed();
    }
  };
  // The worker accepts a single speech request. The first frame primes audio,
  // but only the end of the stream releases the worker for another segment.
  const rendered = renderAfter.then(() => {
    if (!ended) return streamVoiceAvatar(wav, { signal: abort.signal, onFrame });
  }).catch(() => {}).then(() => {
    unavailable = latest < 0;
    if (!ended && started && unavailable) onUnavailable();
    primed();
  });

  const draw = (clock) => {
    if (ended || stopForReducedMotion()) return;
    const target = Math.floor(clock() * 25);
    if (!started && target >= 0) {
      started = true;
      onStart(unavailable);
    }
    const index = Math.min(target, latest);
    if (target - drawn > 5 && !keepFrameOnStop()) canvas.style.visibility = 'hidden';
    if (!loading && index > drawn && target - index <= 3 && frames.has(index)) {
      loading = true;
      decodeAndPaint(
        canvas,
        frames.get(index),
        () => !ended && !stopForReducedMotion() && Math.floor(clock() * 25) - index <= 5,
        () => {
          drawn = index;
          onPainted?.();
          for (const key of frames.keys()) if (key <= index) frames.delete(key);
        },
      ).finally(() => { loading = false; });
    }
    frame = requestAnimationFrame(() => draw(clock));
  };

  return {
    ready,
    rendered,
    start(clock) { if (!ended) draw(clock); },
    stop() {
      if (ended) return;
      ended = true;
      abort.abort();
      frames.clear();
      primed();
      cancelAnimationFrame(frame);
      if (!keepFrameOnStop()) canvas.style.visibility = 'hidden';
      onStop();
    },
  };
}

export default function VoiceCallGenerativePortrait({ running, idleEnabled = true, connecting = false, fill = false, stage = 'idle', avatarFilename = null }) {
  const canvas = useRef(null);
  const restartIdleStageRef = useRef(null);
  const idleStage = normalizeIdleStage(stage);
  const idleStageRef = useRef(idleStage);
  const lastStartedStageRef = useRef(idleStage);
  idleStageRef.current = idleStage;
  const [unavailable, setUnavailable] = useState(false);

  // Drive continuous real AvatarForcing neural frames whenever the model is
  // running (idle, listening, and speaking) on the same 512x512 canvas. Thinking
  // replays recent idle frames so the worker never renders while the LLM does.
  // Speech immediately preempts idle and resumes continuous idle seamlessly
  // afterward with zero snap back to the static placeholder image.
  useEffect(() => {
    const target = canvas.current;
    if (!running || !target) {
      setUnavailable(false);
      if (target) target.style.visibility = 'hidden';
      return undefined;
    }

    const motion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    let disposed = false;
    const speech = new Set();
    let renderTail = Promise.resolve();
    let idleAbort;
    let idleRetryTimer;
    let idleRaf = 0;
    let idleLoading = false;
    let lastIdleDrawAt = 0;
    let hasPaintedFrame = false;
    let holdingIdle = false;
    let currentIdleEpoch;
    const idleQueue = [];
    const heldFrames = [];

    const stopIdlePlayback = () => {
      if (idleRaf) {
        cancelAnimationFrame(idleRaf);
        idleRaf = 0;
      }
      idleQueue.length = 0;
      idleLoading = false;
      holdingIdle = false;
    };

    const stopIdleStream = () => {
      clearTimeout(idleRetryTimer);
      idleRetryTimer = undefined;
      if (idleAbort) {
        idleAbort.abort();
        idleAbort = undefined;
      }
      stopIdlePlayback();
    };

    // Paint and decode callbacks can observe the preference before its change event.
    const stopForReducedMotion = () => {
      if (!motion?.matches) return false;
      stopIdleStream();
      for (const anim of speech) anim.stop();
      hasPaintedFrame = false;
      target.style.visibility = 'hidden';
      return true;
    };

    const paintIdleTick = (now) => {
      if (disposed || speech.size || stopForReducedMotion() || document.hidden) {
        idleRaf = 0;
        return;
      }
      const canLoop = holdingIdle && heldFrames.length > 1;
      if (canLoop && idleQueue.length === 0) idleQueue.push(...pingPong(heldFrames));
      if (!idleLoading && idleQueue.length > 0 && now - lastIdleDrawAt >= FRAME_INTERVAL_MS - 4) {
        const { jpeg, cacheable } = idleQueue.shift();
        const epoch = currentIdleEpoch;
        const replayed = holdingIdle;
        idleLoading = true;
        lastIdleDrawAt = now;
        decodeAndPaint(
          target,
          jpeg,
          () => !disposed && !speech.size && epoch === currentIdleEpoch && !stopForReducedMotion(),
          () => {
            hasPaintedFrame = true;
            if (replayed || !cacheable) return;
            heldFrames.push({ jpeg, cacheable: true });
            if (heldFrames.length > MAX_HELD_FRAMES) heldFrames.shift();
          },
        ).finally(() => { idleLoading = false; });
      }
      if (idleAbort || idleQueue.length > 0 || canLoop) {
        idleRaf = requestAnimationFrame(paintIdleTick);
      } else {
        idleRaf = 0;
      }
    };

    // While the LLM is thinking, the worker would compete with it for the GPU and slow
    // the reply, so cancel neural idle and loop the frames already on hand instead.
    const holdIdleLoop = () => {
      holdingIdle = true;
      if (!idleRaf && heldFrames.length > 1) idleRaf = requestAnimationFrame(paintIdleTick);
    };

    const startIdleStream = () => {
      if (!idleEnabled || disposed || speech.size || stopForReducedMotion() || document.hidden) return;
      stopIdleStream();
      if (idleStageRef.current === 'thinking') {
        holdIdleLoop();
        return;
      }
      const abort = new AbortController();
      idleAbort = abort;
      let receivedAny = false;
      if (!idleRaf) idleRaf = requestAnimationFrame(paintIdleTick);

      streamVoiceAvatarIdle({
        stage: idleStageRef.current,
        signal: abort.signal,
        onFrame: ({ jpeg, idleEpoch, idleAnchorTransition }) => {
          if (abort.signal.aborted || typeof jpeg !== 'string') return;
          // A fresh anchor replaces the old latent trajectory. Never replay
          // pre-anchor frames during thinking or paint a late decoded old frame.
          if (Number.isSafeInteger(idleEpoch) && idleEpoch >= 0 && idleEpoch !== currentIdleEpoch) {
            currentIdleEpoch = idleEpoch;
            idleQueue.length = 0;
            heldFrames.length = 0;
          }
          receivedAny = true;
          setUnavailable(false);
          if (idleQueue.length >= MAX_IDLE_QUEUE) idleQueue.shift();
          idleQueue.push({ jpeg, cacheable: idleAnchorTransition !== true });
          if (!idleRaf) idleRaf = requestAnimationFrame(paintIdleTick);
        },
      }).then(() => {
        if (disposed || abort.signal.aborted || speech.size || motion?.matches || document.hidden) return;
        idleAbort = undefined;
        // Wait for queued frames to play out before chaining the next idle chunk
        // so short/fast chunks never spin in a tight fetch loop.
        const nextDelayMs = receivedAny
          ? Math.max(350, idleQueue.length * FRAME_INTERVAL_MS)
          : 1200;
        idleRetryTimer = setTimeout(startIdleStream, nextDelayMs);
      }).catch(() => {
        if (disposed || abort.signal.aborted || speech.size || motion?.matches || document.hidden) return;
        idleAbort = undefined;
        idleRetryTimer = setTimeout(startIdleStream, 2000);
      });
    };

    const canKeepCanvas = () => idleEnabled && !disposed && !motion?.matches && hasPaintedFrame;

    const detach = bindVoiceOutputVisualizer(wav => {
      if (stopForReducedMotion()) return undefined;
      stopIdleStream();
      const anim = animateWav(target, wav, {
        renderAfter: renderTail,
        stopForReducedMotion,
        keepFrameOnStop: () => speech.size > 1 || canKeepCanvas(),
        onStart: (missingFrames) => {
          // Realtime prepares clips ahead of playback. Only the audio clock
          // can tell us when an earlier clip no longer owns the canvas.
          for (const older of speech) {
            if (older === anim) break;
            older.stop();
          }
          setUnavailable(missingFrames);
        },
        onPainted: () => { hasPaintedFrame = true; },
        onStop: () => {
          speech.delete(anim);
          if (!speech.size) startIdleStream();
        },
        onUnavailable: () => {
          setUnavailable(true);
        },
      });
      speech.add(anim);
      renderTail = anim.rendered;
      return anim;
    });

    const onMotionChange = () => {
      if (!stopForReducedMotion() && !speech.size && !document.hidden) {
        startIdleStream();
      }
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        stopIdleStream();
      } else if (!speech.size && !motion?.matches) {
        startIdleStream();
      }
    };

    const onStageChange = () => {
      if (!speech.size && !motion?.matches && !document.hidden) {
        startIdleStream();
      }
    };

    restartIdleStageRef.current = onStageChange;
    lastStartedStageRef.current = idleStageRef.current;
    motion?.addEventListener?.('change', onMotionChange);
    document.addEventListener('visibilitychange', onVisibilityChange);
    if (!motion?.matches && !document.hidden) {
      startIdleStream();
    } else {
      target.style.visibility = 'hidden';
    }

    return () => {
      disposed = true;
      restartIdleStageRef.current = null;
      detach();
      motion?.removeEventListener?.('change', onMotionChange);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      stopIdleStream();
      for (const anim of speech) anim.stop();
      target.style.visibility = 'hidden';
    };
  }, [running, idleEnabled]);

  // Restart continuous idle with updated posture/guidance only when stage
  // actually transitions between idle, listening, and thinking.
  useEffect(() => {
    if (!running || lastStartedStageRef.current === idleStage) return;
    lastStartedStageRef.current = idleStage;
    restartIdleStageRef.current?.();
  }, [running, idleStage]);

  const originalSrc = avatarImageSrc(avatarFilename);
  return <div className={fill ? 'w-full max-w-full' : 'w-[min(64vw,15rem)] max-w-full'}>
    <div className={`relative aspect-square overflow-hidden bg-port-card ${fill ? 'w-full' : 'rounded-lg shadow-lg'}`}>
      <AvatarPortrait
        filename={avatarFilename}
        cover
        alt={avatarFilename ? 'Channel avatar portrait' : 'Radio operator portrait'}
        className="block size-full object-cover"
      />
      <canvas ref={canvas} role="presentation" width={512} height={512} style={{ visibility: 'hidden' }} className="pointer-events-none absolute inset-0 size-full motion-reduce:invisible!" />
      {connecting && <ConnectingPortrait src={imageThumbnailSrc(originalSrc) ?? originalSrc ?? portraitUrl} fallbackSrc={originalSrc ?? undefined} />}
    </div>
    {running && unavailable && <p role="status" className="px-2 pt-1.5 pb-1 text-center font-mono text-[11px] text-port-text-muted">
      No avatar frames arrived. Voice audio still works.
    </p>}
  </div>;
}
