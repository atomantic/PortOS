import { Clapperboard, ImageIcon } from '../../icons';
import { musicVideoPanelArtReferences } from '../../../../../server/lib/musicVideo/musicVideoConditioning.js';

/**
 * Whether a shot's card leads with "Clip from storyboard": a footage cutaway
 * fitted from a storyboard panel that has no still yet. That tap renders the
 * shot's real still from the panel and its cast and set references, then the
 * server animates it (musicVideoSceneImageHook), so likeness comes from the
 * still renderer rather than from a video model editing the sketch.
 */
export const storyboardClipOffered = ({ scene, layer, performance }) => layer === 'footage' && !performance
  && !scene.referenceImageId && musicVideoPanelArtReferences(scene).length > 0;

/**
 * "Clip from storyboard" (still, then its clip) and "Still only" (the still to
 * review before animating it). `refusal` is what holds the clip back (saving,
 * a lane that is off).
 */
export const storyboardClipActions = ({ refusal = null, generatingFrame = false, onClip, onStill }) => [
  {
    id: 'storyboard-clip', label: generatingFrame ? 'Rendering still…' : 'Clip from storyboard', icon: Clapperboard, busy: generatingFrame, emphasis: 'quiet',
    disabled: Boolean(refusal) || generatingFrame, title: refusal || "Render the shot's still from the panel and its references, then animate that still", onClick: onClip,
  },
  onStill && {
    id: 'storyboard-still', label: 'Still only', icon: ImageIcon, disabled: generatingFrame,
    title: "Render only the shot's still, to review it before rendering its clip", onClick: onStill,
  },
];
