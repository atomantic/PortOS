import { useEffect, useMemo, useState } from 'react';
import { Link2, X } from '../icons';
import Modal from '../ui/Modal';
import CassettePlayer from '../media/CassettePlayer';
import PagePrompts from './PagePrompts';
import PageFileActions from './PageFileActions';
import { getHtmlPageRun } from '../../services/apiHtmlPages.js';
import { previewDocument } from '../../lib/htmlPreviewDoc.js';
import usePagePlayer from './usePagePlayer.js';
import { copyToClipboard } from '../../lib/clipboard.js';
import { formatCount, formatDateTime, formatDurationMs } from '../../lib/formatters';
import { htmlPagesToolLabel } from '../../../../server/lib/htmlPagesToolAccess.js';
import { htmlStoryChallenge, htmlStoryMusicChoice } from '../../../../server/lib/htmlStoryBench.js';

/** The page's own <title>, as plain text, when it has one. */
export const pageTitle = (html) => {
  const raw = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(String(html || ''))?.[1] || '';
  const text = raw.replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
  return text || null;
};

function PlayerBody({ run, page, index, link }) {
  // A custom task's length and title travel on the run, so a later edit or delete of the task never changes the player.
  const challenge = htmlStoryChallenge(run.storyChallenge) || run.storyTask || null;
  const duration = challenge?.durationSec ?? null;
  const player = usePagePlayer(duration);
  const srcDoc = useMemo(() => previewDocument(page.html, { player: true }), [page.html]);
  const title = pageTitle(page.html) || challenge?.runLabel || `Page ${index + 1}`;
  const label = `${run.modelId} — page ${index + 1}`;
  const music = page.musicChoice || htmlStoryMusicChoice(page.html);
  const provider = run.route ? [run.route.providerName, run.route.effort].filter(Boolean).join(' · ') : run.backend;
  const totalMs = Number.isFinite(page.elapsedMs) ? page.elapsedMs + (page.planElapsedMs ?? 0) : null;
  const failed = (page.checks || []).filter((check) => !check.ok).map((check) => check.label);
  const tools = htmlPagesToolLabel(run);
  // Every fact about the run is printed on the cassette.
  const details = [
    challenge && { label: 'Task', value: challenge.runLabel },
    tools && { label: 'Tools', value: tools },
    { label: 'Exec', value: totalMs == null ? '—' : formatDurationMs(totalMs) },
    Number.isFinite(page.planElapsedMs) && { label: 'Plan', value: formatDurationMs(page.planElapsedMs) },
    { label: 'Tokens', value: formatCount(page.completionTokens) },
    Number.isFinite(page.tokensPerSecond) && { label: 'tok/s', value: formatCount(page.tokensPerSecond, { maximumFractionDigits: 1 }) },
    { label: 'Size', value: `${formatCount(page.bytes)} chars` },
    { label: 'Checks', value: `${page.passed}/${page.total}${failed.length ? ` · ${failed.join(', ')}` : ''}` },
    music?.length && { label: 'Music', value: music.map((m) => m.label).join(' + ') },
    { label: 'Done', value: formatDateTime(page.finishedAt || run.finishedAt, '—') },
  ].filter(Boolean);

  return (
    <div className="grid min-h-0 flex-1 items-start gap-4 p-3 lg:grid-cols-[minmax(0,1fr)_24rem]">
      <div className="min-w-0">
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
      </div>
      <aside className="min-w-0 space-y-3" aria-label="About this page">
        <CassettePlayer
          title={title}
          subtitle={`${run.modelId} · ${provider}`}
          playing={player.playing}
          elapsed={player.elapsed}
          duration={player.duration}
          status={player.status}
          details={details}
          onPlay={player.play}
          onPause={player.film ? player.pause : undefined}
          onStop={player.film ? undefined : player.stop}
          onRestart={player.restart}
        />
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
 * with the cassette transport (model, timing, checks) at the top of the column beside it and the prompt and plan below.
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
