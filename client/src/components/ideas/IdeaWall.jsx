/** One day's ideas as rows of whole pictures, tunes and texts; the first day shows them largest. */
import useContainerWidth from '../../hooks/useContainerWidth';
import { PIN_GAP, pinSizes } from '../moodBoard/pinRows';
import IdeaCard from './IdeaCard';
import { ideaPicture, ideaText, waitingText } from './ideaRows';

const NARROW = 600;

function shapeOf(sketch, narrow) {
  if (waitingText(sketch)) return 3;
  if (sketch.width > 0 && sketch.height > 0) return Math.min(3, Math.max(0.5, sketch.width / sketch.height));
  if (sketch.kind === 'clip') return 16 / 9;
  if (sketch.kind === 'image') return 4 / 3;
  if (sketch.kind === 'synth') return 1.25;
  // In a row of several a short text takes less width; alone in its row it is a low card.
  return narrow ? 1.65 : Math.min(1.6, Math.max(1.1, ideaText(sketch).length / 320));
}

export default function IdeaWall({ sketches, first, onOpen, onReact }) {
  const [listRef, width] = useContainerWidth();
  const narrow = width < NARROW;
  // The first day fills about a screen. A day before it takes half of one, and so does a day of words only.
  const share = narrow ? 1.8 : first && sketches.some(ideaPicture) ? 1 : 0.5;
  const sizes = pinSizes(sketches.map((sketch) => shapeOf(sketch, narrow)), width, document.documentElement.clientHeight * share);
  return (
    <ul ref={listRef} role="list" className="flex flex-wrap" style={{ gap: PIN_GAP }}>
      {sketches.map((sketch, index) => (
        <IdeaCard key={sketch.id} sketch={sketch} width={sizes[index]?.width} height={sizes[index]?.height} onOpen={onOpen} onReact={onReact} />
      ))}
    </ul>
  );
}
