import { Link } from '../../lib/router/index.js';
import { isVoiceSourceHref, MAX_VOICE_SOURCE_CARDS, mergeVoiceSourceCards } from '../../../../server/lib/voice/voiceSourceRoutes.js';

export function readVoiceSourceCards(incoming) {
  if (!Array.isArray(incoming)) return [];
  return incoming.slice(0, MAX_VOICE_SOURCE_CARDS).filter(card =>
    card && typeof card.id === 'string' && typeof card.title === 'string'
    && card.title.trim() && card.title.length <= 120 && isVoiceSourceHref(card.kind, card.id, card.href)
    && (card.subtitle === undefined || (typeof card.subtitle === 'string' && card.subtitle.length <= 100)));
}

export default function VoiceSourceCards({ cards }) {
  const sources = mergeVoiceSourceCards([], readVoiceSourceCards(cards));
  if (!sources.length) return null;
  return (
    <ul aria-label="Sources" className="mt-1 grid min-w-0 grid-cols-1 gap-1">
      {sources.map(({ href, title, subtitle }) => (
        <li key={href} className="min-w-0">
          <Link
            to={href}
            className="flex min-h-11 min-w-0 flex-col justify-center rounded border border-port-border bg-port-card px-2 py-1 text-port-accent-text hover:border-port-accent focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2! focus-visible:outline-port-accent"
            title={title}
          >
            <span className="truncate">{title}</span>
            {subtitle && <span className="truncate text-port-text-muted">{subtitle}</span>}
          </Link>
        </li>
      ))}
    </ul>
  );
}
