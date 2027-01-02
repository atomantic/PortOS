/**
 * DevelopAsMenu — "Develop as…" for an idea (#24598) or a sketch from the Ideas feed (#25740): creates one of
 * `targets`, in their order, from the source's text and media, links both ways through a Brain thread, then
 * opens it. "Link to a project…" attaches the source to one already in progress instead and stays
 * on the page (#25021). `unsaved` says that the source has edits a new project would not get, so only linking stays.
 */

import { useState } from 'react';
import { useNavigate } from '../../lib/router/index.js';
import { BookOpen, Clapperboard, Film, LayoutGrid, Lightbulb, Link2, Music, Palette } from '../icons';
import OverflowMenu from '../ui/OverflowMenu';
import toast from '../ui/Toast';
import { formatCount } from '../../lib/formatters';
import ExistingProjectPicker from './ExistingProjectPicker';
import { developIdea } from '../../services/apiBrainThreads.js';

const TARGETS = {
  screenplay: { label: 'Screenplay', icon: Film },
  'music-video': { label: 'Music Video', icon: Clapperboard },
  storyboard: { label: 'Storyboard', icon: LayoutGrid },
  'story-builder': { label: 'Story Builder story', icon: BookOpen },
  'mood-board': { label: 'Mood board', icon: Palette },
  track: { label: 'Track', icon: Music },
  'catalog-idea': { label: 'Catalog idea', icon: Lightbulb },
};
const PROJECTS = ['screenplay', 'music-video', 'storyboard', 'story-builder'];
const LEFT_OUT = {
  clip: 'The clip is not in it yet. It is in Media History.',
  tune: 'The tune is not in it yet. It is in Music.',
};

export default function DevelopAsMenu({ source, targets = PROJECTS, label = 'Develop as…', className = '', triggerClassName = '', showLabel = false, unsaved = false }) {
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
      toast.warning(`Text cut to ${formatCount(limit)} of ${formatCount(length)} characters, the most this ${TARGETS[target].label} holds.`);
    }
    if (result?.leftOut) toast.warning(LEFT_OUT[result.leftOut]);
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
        ...targets.map((target) => ({ id: target, ...TARGETS[target], disabled: busy || unsaved, group: unsaved ? 'Save your changes first' : null, onSelect: () => develop(target) })),
        { id: 'link-existing', label: 'Link to a project…', icon: Link2, disabled: busy, onSelect: () => setLinking(true) },
      ]}
    />
    {linking && <ExistingProjectPicker busy={busy} onPick={linkExisting} />}
    </>
  );
}
