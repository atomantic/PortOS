import { useMemo } from 'react';
import { ExternalLink, Link2, X } from '../icons';
import Modal from '../ui/Modal';
import CassettePlayer from '../media/CassettePlayer';
import PagePrompts from './PagePrompts';
import PageFileActions from './PageFileActions';
import useSavedHtmlPage, { pageTitle } from './useSavedHtmlPage.js';
import { previewDocument } from '../../lib/htmlPreviewDoc.js';
import usePagePlayer from './usePagePlayer.js';
import { copyToClipboard } from '../../lib/clipboard.js';
import { formatCount, formatDateTime, formatDurationMs } from '../../lib/formatters';
import { htmlPagesToolLabel } from '../../../../server/lib/htmlPagesToolAccess.js';
import { htmlStoryChallenge, htmlStoryMusicChoice } from '../../../../server/lib/htmlStoryBench.js';
import { useAnnotationMap } from '../../hooks/useMediaAnnotations';
import { CREATIVE_ANNOTATION_KINDS, htmlPageAnnotationKey } from '../../lib/creativeAnnotationKeys.js';
import CreativeRating from '../media/CreativeRating';

const PAGE_RATING_KINDS = [CREATIVE_ANNOTATION_KINDS.htmlPage];

function PlayerBody({ run, page, index, link }) {
  // A custom task's length and title travel on the run, so a later edit or delete of the task never changes the player.
  const challenge = htmlStoryChallenge(run.storyChallenge) || run.storyTask || null;
  const duration = challenge?.durationSec ?? null;
  const player = usePagePlayer(duration);
  const ratings = useAnnotationMap({ kinds: PAGE_RATING_KINDS });
  const srcDoc = useMemo(() => previewDocument(page.html, { player: true, legacyAnimation: Boolean(challenge) }), [page.html, challenge]);
  const hasTransport = player.mode === 'film' || player.mode === 'page';
  const title = pageTitle(page.html) || challenge?.runLabel || `Page ${index + 1}`;
  const label = `${run.modelId} — page ${index + 1}`;
  const music = page.musicChoice || htmlStoryMusicChoice(page.html);
  const provider = run.route ? [run.route.providerName, run.route.effort].filter(Boolean).join(' · ') : run.backend;
  const totalMs = Number.isFinite(page.elapsedMs) ? page.elapsedMs + (page.planElapsedMs ?? 0) : null;
  const failed = (page.checks || []).filter((check) => !check.ok).map((check) => check.label);
  const tools = htmlPagesToolLabel(run);
  // Keep the run details in both views; only animations need a transport.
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
            className="block aspect-video w-full border-0 bg-black"
          />
        </div>
      </div>
      <aside className="min-w-0 space-y-3" aria-label="About this page">
        {hasTransport ? (
          <CassettePlayer
            title={title}
            subtitle={`${run.modelId} · ${provider}`}
            playing={player.playing}
            elapsed={player.elapsed}
            duration={player.duration}
            status={player.status}
            details={details}
            onPlay={player.play}
            onPause={player.mode === 'film' ? player.pause : undefined}
            onStop={player.mode === 'page' ? player.stop : undefined}
            onRestart={player.restart}
          />
        ) : (
          <section className="space-y-3 rounded-xl border border-port-border p-3">
            {player.mode === 'interactive' && (
              <a href={`${link}/launch`} target="_blank" rel="noopener noreferrer" className="port-btn port-btn-primary min-h-[44px] gap-2">
                <ExternalLink size={16} aria-hidden="true" /> Open full page
              </a>
            )}
            <h3 className="break-words text-sm font-medium text-port-text">{run.modelId} · {provider}</h3>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-xs">
              {details.map(({ label: name, value }) => (
                <div key={name} className="contents">
                  <dt className="text-port-text-muted">{name}</dt>
                  <dd className="break-words text-port-text">{value}</dd>
                </div>
              ))}
            </dl>
          </section>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <CreativeRating annotationKey={htmlPageAnnotationKey(run.id, index, page)} annotations={ratings.annotations}
            onUpdate={ratings.updateAnnotation} label={label} />
          <PageFileActions runId={run.id} index={index} label={label} />
          <button
            type="button"
            onClick={() => copyToClipboard(`${window.location.origin}${link}`, 'Link copied')}
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded border border-port-border px-3 text-xs text-port-text hover:border-port-accent hover:text-port-text"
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

/** Preview a saved page at its gallery link with playback controls only when supported. */
export default function HtmlPagePlayer({ runId, index, link, onClose }) {
  const { run, page, status } = useSavedHtmlPage(runId, index);
  const heading = page ? (pageTitle(page.html) || `${run.modelId} — page ${index + 1}`) : 'Player';

  return (
    <Modal open onClose={onClose} size="3xl" usePortal ariaLabel={heading} panelClassName="flex flex-col rounded-xl border border-port-border bg-port-card">
      <div className="flex items-center justify-between gap-2 border-b border-port-border px-3 py-2">
        <h2 className="min-w-0 truncate text-sm font-semibold text-port-text">{heading}</h2>
        <button type="button" onClick={onClose} aria-label="Close player" className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded border border-port-border text-port-text hover:border-port-accent hover:text-port-text">
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      {page?.html
        ? <PlayerBody key={`${runId}:${index}`} run={run} page={page} index={index} link={link} />
        : (
          <p role="status" className="p-6 text-center text-sm text-port-text-muted">
            {status}
          </p>
        )}
    </Modal>
  );
}
