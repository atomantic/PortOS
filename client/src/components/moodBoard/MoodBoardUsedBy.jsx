import { useCallback } from 'react';
import { Link } from '../../lib/router/index.js';
import ListLoadError from '../ui/ListLoadError';
import useListResource from '../../hooks/useListResource';
import { getMoodBoardUsages } from '../../services/apiMoodBoard';

const GROUPS = [
  { key: 'films', label: 'Films', path: (id) => `/film/${encodeURIComponent(id)}` },
  { key: 'musicVideos', label: 'Music videos', path: (id) => `/music-video/${encodeURIComponent(id)}/setup` },
  { key: 'storyboards', label: 'Storyboards', path: (id) => `/storyboards/${encodeURIComponent(id)}` },
  { key: 'codeAnimations', label: 'Code animations', path: (id) => `/code-animation/${encodeURIComponent(id)}` },
];

/** "Used by" row of a Mood Board: the films, music videos, storyboards and code animations that link it. */
export default function MoodBoardUsedBy({ boardId }) {
  const read = useCallback(async () => {
    const usages = await getMoodBoardUsages(boardId, { silent: true });
    return GROUPS.flatMap(({ key, label, path }) => (Array.isArray(usages?.[key]) ? usages[key] : []).map((item) => ({ ...item, key: `${key}:${item.id}`, label, to: path(item.id) })));
  }, [boardId]);
  const { items, state, error, retry } = useListResource(read);
  if (state === 'loading') return null;
  if (state === 'error') return <ListLoadError what="where this board is used" error={error} onRetry={retry} />;
  if (items.length === 0) return null;
  return (
    <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-gray-400">
      <span>Used by</span>
      {items.map((item) => (
        <Link key={item.key} to={item.to} className="text-port-accent hover:underline" title={item.label}>{item.name || item.id}</Link>
      ))}
    </p>
  );
}
