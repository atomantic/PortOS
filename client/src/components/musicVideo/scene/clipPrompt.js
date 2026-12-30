import { storyboardShotDirection } from '../../../../../server/lib/musicVideo/musicVideoShotPrompt.js';

/** The shot's clip prompt (its shot prompt off footage), as `ShotPrompt` takes it, kept in sync with a storyboard panel until the director types. */
export function clipPrompt({ scene, layer, fromSheet, fieldId, applyPatch, markDirty, clearDirty, saveIfDirty, onEditLocal, onSave }) {
  // A storyboard-linked shot's prompt is its panel's direction, read live so it stays in
  // sync, until the director types one of their own; typing the panel's words back re-links it.
  const boardDirection = storyboardShotDirection(scene);
  const followsBoard = !!boardDirection && !scene.prompt?.trim();
  const isFootage = layer === 'footage';
  return {
    id: fieldId('prompt'),
    label: isFootage ? 'Clip prompt' : 'Shot prompt',
    help: isFootage ? {
      label: 'About the clip prompt',
      text: `What happens during the clip. The video model gets this text with the start frame (and end frame, if used)${fromSheet ? ', followed by the shot details' : ''}. What the frame looks like is its own prompt on the Frames tab.`,
    } : { label: 'About the shot prompt', text: 'Describes the shot. The frame renders from it only when its own frame prompt is empty.' },
    value: followsBoard ? boardDirection : scene.prompt || '',
    placeholder: isFootage ? 'What happens in this shot' : 'What this shot shows',
    onCommit: (text) => { markDirty('prompt'); onEditLocal(scene.sceneId, { prompt: text }); },
    onSave: (text) => saveIfDirty('prompt', { prompt: boardDirection && text.trim() === boardDirection ? '' : text }),
    above: [scene.beatNeedsReview && {
      id: 'beat', tone: 'warning', text: 'Needs its own beat — this prompt was copied from the longer shot.',
      action: { label: 'Mark beat ready', onClick: () => applyPatch({ beatNeedsReview: false }) },
    }],
    notices: [boardDirection && (followsBoard ? { id: 'board', testId: 'prompt-from-storyboard', text: 'From the storyboard panel · stays in sync' } : {
      id: 'own', testId: 'prompt-own', text: "This shot's own prompt, not the panel's",
      action: { label: 'Use storyboard direction', onClick: () => { clearDirty('prompt'); onEditLocal(scene.sceneId, { prompt: '' }); onSave(scene.sceneId, { prompt: '' }); } },
    })],
  };
}
