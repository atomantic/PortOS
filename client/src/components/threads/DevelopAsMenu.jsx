/**
 * DevelopAsMenu — "Develop as…" for an idea (#24598): creates a screenplay or Music Video from the idea's text,
 * links both ways through a Brain thread, then opens the new project.
 */

import { useState } from 'react';
import { useNavigate } from '../../lib/router/index.js';
import { Clapperboard, Film } from '../icons';
import OverflowMenu from '../ui/OverflowMenu';
import { developIdea } from '../../services/apiBrainThreads.js';

export default function DevelopAsMenu({ source, className = '', triggerClassName = '' }) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);

  const develop = async (target) => {
    if (busy) return;
    setBusy(true);
    const result = await developIdea(source, target).catch(() => null);
    setBusy(false);
    if (result?.target?.openPath) navigate(result.target.openPath);
  };

  return (
    <OverflowMenu
      label="Develop as…"
      className={className}
      triggerClassName={triggerClassName}
      items={[
        { id: 'screenplay', label: 'Screenplay', icon: Film, disabled: busy, onSelect: () => develop('screenplay') },
        { id: 'music-video', label: 'Music Video', icon: Clapperboard, disabled: busy, onSelect: () => develop('music-video') },
      ]}
    />
  );
}
