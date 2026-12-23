// Quiet "One-minute drill" text link beside a running render's progress. It waits
// until POST is known to be on and not done today, and hiding it lasts for the day.
import { useEffect, useState } from 'react';
import { X } from '../../icons';
import { Link, useLocation } from '../../../lib/router/index.js';
import { getPostStats } from '../../../services/apiMeatspace.js';
import { useInstanceFeatures } from '../../../hooks/useInstanceFeatures.js';
import { safeReadStorage, safeWriteStorage } from '../../../lib/safeStorage.js';
import PostPromptShown from './PostPromptShown';

const HIDDEN_DAY_KEY = 'portos.post.renderOfferHidden';
const today = () => new Date().toDateString();

export default function RenderPracticeOffer() {
  const { features } = useInstanceFeatures();
  const [hidden, setHidden] = useState(() => safeReadStorage(HIDDEN_DAY_KEY) === today());
  if (hidden || features?.find((feature) => feature.id === 'post')?.enabled !== true) return null;
  return <Offer onHide={() => { safeWriteStorage(HIDDEN_DAY_KEY, today()); setHidden(true); }} />;
}

function Offer({ onHide }) {
  const { pathname, search } = useLocation();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let current = true;
    getPostStats(undefined, { silent: true })
      .then((stats) => { if (current) setOpen(stats?.completedToday === false); })
      .catch(() => {});
    return () => { current = false; };
  }, []);
  if (!open) return null;
  return (
    <span className="ml-auto flex shrink-0 items-center text-xs text-port-text-muted">
      <PostPromptShown surface="render" />
      <Link to={`/post/launcher?${new URLSearchParams({ start: 'one', from: 'render', returnTo: `${pathname}${search}` })}`}
        className="inline-flex min-h-[44px] items-center hover:text-port-text hover:underline pointer-fine:sm:min-h-[24px]">
        One-minute drill
      </Link>
      <button type="button" onClick={onHide} aria-label="Hide the one-minute drill for today" title="Hide for today"
        className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded hover:text-port-text pointer-fine:sm:min-h-[24px] pointer-fine:sm:min-w-[24px]">
        <X size={12} aria-hidden="true" />
      </button>
    </span>
  );
}
