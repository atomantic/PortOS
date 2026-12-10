import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link2, X } from '../icons';
import Modal from '../ui/Modal';
import CassettePlayer from '../media/CassettePlayer';
import PagePrompts from './PagePrompts';
import PageFileActions from './PageFileActions';
import { getHtmlPageRun } from '../../services/apiHtmlPages.js';
import { PLAYER_BRIDGE_SOURCE, previewDocument } from '../../lib/htmlPreviewDoc.js';
import { copyToClipboard } from '../../lib/clipboard.js';
import { formatCount, formatDateTime, formatDurationMs } from '../../lib/formatters';
import { htmlPagesToolLabel } from '../../../../server/lib/htmlPagesToolAccess.js';
import { htmlStoryChallenge, htmlStoryMusicChoice } from '../../../../server/lib/htmlStoryBench.js';

// How long Play waits to hear sound start before suggesting the film's own control.
const START_HINT_MS = 4000;

/** The page's own <title>, as plain text, when it has one. */
export const pageTitle = (html) => {
  const raw = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(String(html || ''))?.[1] || '';
  const text = raw.replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
  return text || null;
};

/**
 * Drives one sandboxed page through its player bridge: Play presses the page's own control, the clock
 * starts when the page's sound or media really starts, Stop reloads the frame (the only stop every page
 * honours), and Replay reloads and plays again.
 */
function usePagePlayer(duration) {
  const frameRef = useRef(null);
  const [frameKey, setFrameKey] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [status, setStatus] = useState(null);
  const startedAt = useRef(0);
  const playOnLoad = useRef(false);
  const hintTimer = useRef(null);

  const send = useCallback((type) => {
    frameRef.current?.contentWindow?.postMessage({ source: PLAYER_BRIDGE_SOURCE, type }, '*');
  }, []);
  const clearHint = () => { clearTimeout(hintTimer.current); hintTimer.current = null; };

  useEffect(() => {
    const onMessage = (event) => {
      if (event.source !== frameRef.current?.contentWindow || event.data?.source !== PLAYER_BRIDGE_SOURCE) return;
      if (event.data.type === 'started') {
        clearHint();
        startedAt.current = performance.now();
        setElapsed(0);
        setPlaying(true);
        setStatus(null);
      } else if (event.data.type === 'pressed') {
        setStatus((current) => current || 'Starting…');
      } else if (event.data.type === 'no-control') {
        clearHint();
        setStatus('This page has no Play control. It plays on its own.');
      }
    };
    window.addEventListener('message', onMessage);
    return () => { window.removeEventListener('message', onMessage); clearHint(); };
  }, []);

  // A local display clock while playing; it reads the time the page's sound started and stops at the end.
  useEffect(() => {
    if (!playing) return undefined;
    // biome-ignore lint/plugin/lint-no-view-interval: Local display clock for the player; no I/O.
    const tick = setInterval(() => {
      const seconds = (performance.now() - startedAt.current) / 1000;
      if (duration > 0 && seconds >= duration) {
        setElapsed(duration);
        setPlaying(false);
        return;
      }
      setElapsed(seconds);
    }, 250);
    return () => clearInterval(tick);
  }, [playing, duration]);

  const play = useCallback(() => {
    setStatus('Starting…');
    send('play');
    clearHint();
    hintTimer.current = setTimeout(() => setStatus('Still silent? Press Play in the film itself.'), START_HINT_MS);
  }, [send]);
  const reset = () => { clearHint(); setPlaying(false); setElapsed(0); setStatus(null); setFrameKey((key) => key + 1); };
  const stop = useCallback(reset, []);
  const replay = useCallback(() => { reset(); playOnLoad.current = true; }, []);
  const onFrameLoad = useCallback(() => {
    if (!playOnLoad.current) return;
    playOnLoad.current = false;
    play();
  }, [play]);

  return { frameRef, frameKey, playing, elapsed, status, play, stop, replay, onFrameLoad };
}

function Fact({ label, children }) {
  return (
    <div className="flex items-baseline justify-between gap-3 border-b border-port-border/60 py-1.5 text-xs last:border-b-0">
      <dt className="shrink-0 text-gray-500">{label}</dt>
      <dd className="min-w-0 break-words text-right text-gray-200">{children}</dd>
    </div>
  );
}

function PlayerBody({ run, page, index, link }) {
  const challenge = htmlStoryChallenge(run.storyChallenge);
  const duration = challenge?.durationSec ?? null;
  const player = usePagePlayer(duration);
  const srcDoc = useMemo(() => previewDocument(page.html, { player: true }), [page.html]);
  const title = pageTitle(page.html) || challenge?.runLabel || `Page ${index + 1}`;
  const label = `${run.modelId} — page ${index + 1}`;
  const music = page.musicChoice || htmlStoryMusicChoice(page.html);
  const provider = run.route ? [run.route.providerName, run.route.effort].filter(Boolean).join(' · ') : run.backend;
  const totalMs = Number.isFinite(page.elapsedMs) ? page.elapsedMs + (page.planElapsedMs ?? 0) : null;
  const failed = (page.checks || []).filter((check) => !check.ok).map((check) => check.label);
  const details = [
    duration && { label: 'LEN', value: `${duration}s` },
    music?.length && { label: 'MUSIC', value: music.map((m) => m.label).join(' + ') },
    { label: 'CHECKS', value: `${page.passed}/${page.total}` },
  ].filter(Boolean);

  return (
    <div className="grid min-h-0 flex-1 gap-4 p-3 lg:grid-cols-[minmax(0,1fr)_20rem]">
      <div className="min-w-0">
        <CassettePlayer
          title={title}
          subtitle={`${run.modelId} · ${provider}`}
          playing={player.playing}
          elapsed={player.elapsed}
          duration={duration}
          status={player.status}
          details={details}
          onPlay={player.play}
          onStop={player.stop}
          onReplay={player.replay}
        >
          <div className="overflow-hidden rounded-xl border border-port-border bg-black">
            <iframe
              key={player.frameKey}
              ref={player.frameRef}
              title={`${title} (${label})`}
              sandbox="allow-scripts"
              allow="autoplay; fullscreen"
              referrerPolicy="no-referrer"
              srcDoc={srcDoc}
              onLoad={player.onFrameLoad}
              className="block aspect-video w-full border-0 bg-black"
            />
          </div>
        </CassettePlayer>
      </div>
      <aside className="min-w-0 space-y-3" aria-label="About this page">
        <dl className="rounded-lg border border-port-border bg-port-bg px-3 py-1">
          <Fact label="Model"><span className="font-mono">{run.modelId}</span></Fact>
          <Fact label="Runs on">{provider}</Fact>
          {htmlPagesToolLabel(run) && <Fact label="Tools">{htmlPagesToolLabel(run)}</Fact>}
          {challenge && <Fact label="Task">{challenge.runLabel}</Fact>}
          <Fact label="Execution time">{totalMs == null ? '—' : formatDurationMs(totalMs)}</Fact>
          {Number.isFinite(page.planElapsedMs) && <Fact label="Planning">{formatDurationMs(page.planElapsedMs)}</Fact>}
          <Fact label="Tokens">{formatCount(page.completionTokens)}</Fact>
          <Fact label="tok/s">{formatCount(page.tokensPerSecond, { maximumFractionDigits: 1 })}</Fact>
          <Fact label="Size">{formatCount(page.bytes)} chars</Fact>
          <Fact label="Checks">{page.passed}/{page.total}{failed.length ? ` · ${failed.join(', ')}` : ''}</Fact>
          {music?.length > 0 && <Fact label="Music">{music.map((m) => m.label).join(' + ')}</Fact>}
          <Fact label="Finished">{formatDateTime(page.finishedAt || run.finishedAt, '—')}</Fact>
        </dl>
        <div className="flex flex-wrap items-center gap-2">
          <PageFileActions runId={run.id} index={index} label={label} />
          <button
            type="button"
            onClick={() => copyToClipboard(`${window.location.origin}${link}`, 'Link copied')}
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded border border-port-border px-3 text-xs text-gray-300 hover:border-port-accent hover:text-white"
          >
            <Link2 size={14} aria-hidden="true" /> Copy link
          </button>
        </div>
        {page.error && <p role="status" className="break-words text-xs text-port-warning">{page.error}</p>}
        <PagePrompts run={run} page={page} index={index} label={label} open />
      </aside>
    </div>
  );
}

/**
 * The standard player for one generated page, opened from its deep link: the page in a sandboxed frame
 * driven by a cassette transport, with the model, its timing and checks, and the prompt and plan beside it.
 * `link` is this player's own path, for Copy link.
 */
export default function HtmlPagePlayer({ runId, index, link, onClose }) {
  const [state, setState] = useState({ runId, run: null, error: null });
  useEffect(() => {
    let active = true;
    setState({ runId, run: null, error: null });
    getHtmlPageRun(runId, { silent: true })
      .then((run) => { if (active) setState({ runId, run, error: null }); })
      .catch((error) => { if (active) setState({ runId, run: null, error }); });
    return () => { active = false; };
  }, [runId]);
  const run = state.runId === runId ? state.run : null;
  const page = run?.pages?.[index];
  const heading = page ? (pageTitle(page.html) || `${run.modelId} — page ${index + 1}`) : 'Player';

  return (
    <Modal open onClose={onClose} size="3xl" usePortal ariaLabel={heading} panelClassName="flex flex-col rounded-xl border border-port-border bg-port-card">
      <div className="flex items-center justify-between gap-2 border-b border-port-border px-3 py-2">
        <h2 className="min-w-0 truncate text-sm font-semibold text-white">{heading}</h2>
        <button type="button" onClick={onClose} aria-label="Close player" className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded border border-port-border text-gray-300 hover:border-port-accent hover:text-white">
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      {page?.html
        ? <PlayerBody key={`${runId}:${index}`} run={run} page={page} index={index} link={link} />
        : (
          <p role="status" className="p-6 text-center text-sm text-gray-400">
            {state.error
              ? (state.error.status === 404 ? 'That run no longer exists.' : `Could not load this page: ${state.error.message}`)
              : run ? 'That page has no HTML to play.' : 'Loading…'}
          </p>
        )}
    </Modal>
  );
}
