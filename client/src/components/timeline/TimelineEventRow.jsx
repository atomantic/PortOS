import { useId, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import {
  Mail, MailOpen, Send, CalendarDays, Music, Play, MessageSquare, Activity, MapPin, Globe,
} from '../icons';
import { formatClockTime, formatDurationSec } from '../../lib/formatters';
import { isHttpUrl } from '../../lib/urlNormalize';
import { isGoogleActivitySource } from '../../lib/aiPrivate';

const SOURCE_ICON = {
  gmail: Mail,
  outlook: Mail,
  teams: MessageSquare,
  imap: Mail,
  calendar: CalendarDays,
  imessage: MessageSquare,
  signal: MessageSquare,
  spotify: Music,
  youtube: Play,
  location: MapPin,
  discord: MessageSquare,
  browser: Globe,
};

function kindIcon(kind, source) {
  if (kind === 'message.sent') return Send;
  if (kind === 'message.received') return MailOpen;
  if (kind === 'calendar.event') return CalendarDays;
  if (kind === 'place.visit') return MapPin;
  if (kind === 'web.visit') return Globe;
  return Object.hasOwn(SOURCE_ICON, source) ? SOURCE_ICON[source] : Activity;
}

function KindBadge({ kind }) {
  const label = kind === 'message.sent' ? 'Sent'
    : kind === 'message.received' ? 'Received'
      : kind === 'calendar.event' ? 'Event'
        : kind === 'place.visit' ? 'Visit'
          : kind === 'web.visit' ? 'Web'
            : kind;
  return (
    <span className="rounded bg-port-bg px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-gray-400">
      {label}
    </span>
  );
}

// `timezone` is the server's configured user timezone — event times render in
// it so rows line up with the day window and histogram buckets even when the
// browser is in a different zone (e.g. viewing remotely over Tailscale).
export default function TimelineEventRow({ event, timezone }) {
  const [expanded, setExpanded] = useState(false);
  const detailId = useId();
  const Icon = kindIcon(event.kind, event.source);
  const when = new Date(event.happenedAt);
  const people = event.participants || [];
  const participants = people
    .map((p) => p.name || p.email || p.phone)
    .filter(Boolean)
    .slice(0, 4)
    .join(', ');
  const title = event.title || '(untitled)';
  const textClass = expanded ? 'whitespace-pre-wrap break-words' : 'truncate';
  const hasMetadata = Object.keys(event.metadata || {}).length > 0;
  return (
    <div data-ai-private={isGoogleActivitySource(event.source) || undefined} className="flex gap-3 rounded border border-port-border bg-port-card p-3 min-w-0">
      <div className="flex flex-col items-center pt-0.5">
        <Icon size={16} className="text-port-accent" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-xs text-gray-500">{formatClockTime(when, { timeZone: timezone })}</span>
          <KindBadge kind={event.kind} />
          <span className="text-[10px] uppercase tracking-wide text-gray-500">{event.source}</span>
          {Number.isFinite(event.durationS) && event.durationS > 0 && (
            <span className="text-[10px] text-gray-500">{formatDurationSec(event.durationS)}</span>
          )}
        </div>
        <div className={`mt-1 font-medium text-gray-100 ${textClass}`}>{title}</div>
        {event.summary && <div className={`mt-0.5 text-sm text-gray-400 ${textClass}`}>{event.summary}</div>}
        {!expanded && participants && <div className="mt-0.5 truncate text-xs text-gray-500">{participants}</div>}
        <div id={detailId} hidden={!expanded} className="mt-2 space-y-2 text-sm text-gray-400">
          {expanded && (
            <>
              {people.length > 0 && (
                <ul aria-label="Participants" className="space-y-1 break-words">
                  {people.map((person, index) => {
                    const label = [person.name, person.email, person.phone].filter(Boolean).join(' · ') || 'Tribe contact';
                    return (
                      <li key={`${index}-${label}`}>
                        {person.personId ? (
                          <Link className="text-port-accent underline" to={`/tribe?${new URLSearchParams({ person: person.personId })}`}>
                            {label}
                          </Link>
                        ) : label}
                      </li>
                    );
                  })}
                </ul>
              )}
              {isHttpUrl(event.url) && (
                <a className="text-port-accent underline" href={event.url} target="_blank" rel="noopener noreferrer">
                  Open event link
                </a>
              )}
              {hasMetadata && (
                <div>
                  <div className="text-xs font-medium">Metadata</div>
                  <pre className="whitespace-pre-wrap break-words text-xs">{JSON.stringify(event.metadata, null, 2)}</pre>
                </div>
              )}
            </>
          )}
        </div>
      </div>
      <button
        type="button"
        className="self-start min-h-10 rounded border border-port-border px-2 text-xs text-gray-300 hover:border-port-accent"
        aria-expanded={expanded}
        aria-controls={detailId}
        aria-label={`${expanded ? 'Hide' : 'Show'} details for ${title}`}
        onClick={() => setExpanded((value) => !value)}
      >
        {expanded ? 'Hide details' : 'Details'}
      </button>
    </div>
  );
}
