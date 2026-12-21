/**
 * DevelopAsMenu — "Develop as…" for an idea or kept Workbench draft (#24598, #24711): creates a screenplay or
 * Music Video from the source's text, links both ways through a Brain thread, then opens the new project.
 */

import { useState } from 'react';
import { useNavigate } from '../../lib/router/index.js';
import { Clapperboard, Film, LayoutGrid } from '../icons';
import OverflowMenu from '../ui/OverflowMenu';
import toast from '../ui/Toast';
import { formatCount } from '../../lib/formatters';
import { developIdea } from '../../services/apiBrainThreads.js';

export default function DevelopAsMenu({ source, label = 'Develop as…', className = '', triggerClassName = '' }) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);

  const develop = async (target) => {
    if (busy) return;
    setBusy(true);
    const result = await developIdea(source, target).catch(() => null);
    setBusy(false);
    if (result?.truncated) {
      const { limit, length } = result.truncated;
      toast.warning(`Seed text cut to ${formatCount(limit)} of ${formatCount(length)} characters for the Music Video concept.`);
    }
    if (result?.target?.openPath) navigate(result.target.openPath);
  };

  return (
    <OverflowMenu
      label={label}
      className={className}
      triggerClassName={triggerClassName}
      items={[
        { id: 'screenplay', label: 'Screenplay', icon: Film, disabled: busy, onSelect: () => develop('screenplay') },
        { id: 'music-video', label: 'Music Video', icon: Clapperboard, disabled: busy, onSelect: () => develop('music-video') },
        { id: 'storyboard', label: 'Storyboard', icon: LayoutGrid, disabled: busy, onSelect: () => develop('storyboard') },
      ]}
    />
  );
}
