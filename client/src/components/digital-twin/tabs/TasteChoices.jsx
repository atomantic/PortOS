/** Shows what the user's own ratings, boards, picks and release notes say, with a link to each. */
import { useCallback, useEffect, useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import { Check, ThumbsDown, ThumbsUp } from '../../icons';
import BrailleSpinner from '../../BrailleSpinner';
import ListLoadError from '../../ui/ListLoadError';
import { formatCount, formatDateShort } from '../../../lib/formatters';
import { getTasteReactions } from '../../../services/apiDigitalTwin.js';

const SOURCE_LABELS = {
  commission: 'Commission reactions',
  annotation: 'Stars, ratings and notes',
  take: 'Music take thumbs and notes',
  board: 'Mood board looks and pins',
  mark: 'Music video marks and take notes',
  film: 'Film takes rejected for their look',
  pick: 'Picks in finished videos',
  release: 'Release notes',
  sketch: 'Sketches',
};
const VERDICTS = {
  like: { Icon: ThumbsUp, label: 'Liked', tone: 'text-port-success' },
  dislike: { Icon: ThumbsDown, label: 'Disliked', tone: 'text-port-error' },
  picked: { Icon: Check, label: 'Picked', tone: 'text-port-text-muted' },
};
const FIRST_ROWS = 6;

function Reaction({ reaction }) {
  const { Icon, label, tone } = VERDICTS[reaction.verdict];
  const text = reaction.note || reaction.subject;
  return (
    <li className="flex gap-3 py-2.5">
      <Icon size={15} className={`mt-0.5 shrink-0 ${tone}`} aria-label={label} />
      <div className="min-w-0 flex-1">
        <p className="line-clamp-2 break-words text-sm text-port-text">
          {reaction.link ? <Link to={reaction.link} className="hover:text-port-accent hover:underline">{text}</Link> : text}
        </p>
        <p className="mt-0.5 truncate text-xs text-port-text-muted">
          {[reaction.context, reaction.at && formatDateShort(reaction.at)].filter(Boolean).join(' · ')}
        </p>
      </div>
    </li>
  );
}

export default function TasteChoices() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const load = useCallback(async () => {
    setError(null);
    await getTasteReactions({ silent: true }).then(setData, setError);
  }, []);
  useEffect(() => { load(); }, [load]);
  const [showAll, setShowAll] = useState(false);
  const reactions = data?.reactions || [];
  const read = (data?.sources || []).filter(({ state, count }) => state === 'ready' && count > 0);
  const missing = (data?.sources || []).filter(({ state, incomplete }) => state === 'unavailable' || incomplete);

  return (
    <section aria-labelledby="taste-choices-heading" className="min-w-0 rounded-lg border border-port-border bg-port-card p-4 sm:p-6">
      <h3 id="taste-choices-heading" className="text-base font-semibold text-port-text">What your choices say</h3>
      {!data && !error && <BrailleSpinner text="Reading your choices" />}
      {error && <ListLoadError className="mt-3" what="your choices" error={error} onRetry={load} />}
      {data && (
        <>
          <p className="mt-1 text-xs leading-relaxed text-port-text-muted">
            {read.length
              ? read.map(({ source, count }) => `${SOURCE_LABELS[source] || source} ${formatCount(count)}`).join(' · ')
              : 'Nothing yet. Star or rate a picture, pin it to a mood board, or react to a commission.'}
          </p>
          {reactions.length > 0 && (
            <ul className="mt-3 divide-y divide-port-border">
              {(showAll ? reactions : reactions.slice(0, FIRST_ROWS)).map((reaction) => <Reaction key={reaction.key} reaction={reaction} />)}
            </ul>
          )}
          {reactions.length > FIRST_ROWS && (
            <button type="button" aria-expanded={showAll} onClick={() => setShowAll(!showAll)}
              className="mt-1 min-h-[44px] text-sm text-port-accent hover:underline">
              {showAll ? 'Show fewer' : `Show ${reactions.length - FIRST_ROWS} more`}
            </button>
          )}
          {missing.length > 0 && (
            <p className="mt-2 text-xs text-port-text-muted">
              Not available now: {missing.map(({ source }) => (SOURCE_LABELS[source] || source).toLowerCase()).join(', ')}.
            </p>
          )}
        </>
      )}
    </section>
  );
}
