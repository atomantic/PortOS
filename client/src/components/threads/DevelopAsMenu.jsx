/**
 * DevelopAsMenu — "Develop as…" for an idea or kept Workbench draft (#24598, #24711): creates a screenplay,
 * Music Video, Storyboard or Story Builder story from the source's text, links both ways through a Brain thread,
 * then opens the new project. "Link to an existing project…" attaches the source to one already in progress instead
 * and stays on the page (#25021).
 */

import { useState } from 'react';
import { useNavigate } from '../../lib/router/index.js';
import { BookOpen, Clapperboard, Film, LayoutGrid, Link2 } from '../icons';
import OverflowMenu from '../ui/OverflowMenu';
import toast from '../ui/Toast';
import { formatCount } from '../../lib/formatters';
import ExistingProjectPicker from './ExistingProjectPicker';
import { developIdea } from '../../services/apiBrainThreads.js';

export default function DevelopAsMenu({ source, label = 'Develop as…', className = '', triggerClassName = '', showLabel = false }) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);

  const [linking, setLinking] = useState(false);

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

  const linkExisting = async ({ target, targetId, name }) => {
    if (busy) return;
    setBusy(true);
    const result = await developIdea(source, target, { targetId }).catch(() => null);
    setBusy(false);
    if (!result) return;
    setLinking(false);
    toast.success(`Linked to ${name}`);
  };

  return (
    <>
    <OverflowMenu
      label={label}
      className={className}
      triggerClassName={triggerClassName}
      showLabel={showLabel}
      items={[
        { id: 'screenplay', label: 'Screenplay', icon: Film, disabled: busy, onSelect: () => develop('screenplay') },
        { id: 'music-video', label: 'Music Video', icon: Clapperboard, disabled: busy, onSelect: () => develop('music-video') },
        { id: 'storyboard', label: 'Storyboard', icon: LayoutGrid, disabled: busy, onSelect: () => develop('storyboard') },
        { id: 'story-builder', label: 'Story Builder story', icon: BookOpen, disabled: busy, onSelect: () => develop('story-builder') },
        { id: 'link-existing', label: 'Link to an existing project…', icon: Link2, disabled: busy, onSelect: () => setLinking(true) },
      ]}
    />
    {linking && <ExistingProjectPicker busy={busy} onPick={linkExisting} />}
    </>
  );
}
