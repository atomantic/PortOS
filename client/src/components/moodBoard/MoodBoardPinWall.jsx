import { useCallback, useRef, useState } from 'react';
import useContainerWidth from '../../hooks/useContainerWidth';
import { isMoodBoardItemAnalyzed } from '../../lib/moodBoardAnalysis';
import { moodBoardItemSrc } from '../../lib/moodBoardItemSrc';
import MoodBoardItemCard from './MoodBoardItemCard';
import { PIN_GAP, pinSizes } from './pinRows';

// Each picture's width / height by URL, from the board read or the loaded picture. A mutation
// answers with a board that has no sizes, so what is known here keeps the wall in place.
const knownShapes = new Map();
const NARROWEST = 0.4;

function pinShape(item) {
  // A long note gets a wider box, so its text fits without scrolling.
  if (item.type === 'text') return Math.min(2.2, Math.max(1, (item.text?.length || 0) / 180));
  const src = moodBoardItemSrc(item);
  if (src && item.width > 0 && item.height > 0) knownShapes.set(src, item.width / item.height);
  return Math.max(NARROWEST, knownShapes.get(src) ?? (item.type === 'video' ? 16 / 9 : 4 / 3));
}

/** True when a picture or video on the board still has no analysis, which is when the "Analyzed" marks tell pins apart. */
export const someUnanalyzed = (items) => items.some((item) => item.type !== 'text' && !isMoodBoardItemAnalyzed(item));

/** The board's pins as a wall of whole pictures. */
export default function MoodBoardPinWall({ items, playingItemId, extractingItemId, renderingItemId, leaveGuard, ...actions }) {
  const [listRef, width] = useContainerWidth();
  const [, setLearned] = useState(0);
  const learnShape = useCallback((src, shape) => {
    const known = knownShapes.get(src);
    knownShapes.set(src, shape);
    if (!known || Math.abs(known - shape) > known * 0.02) setLearned((n) => n + 1);
  }, []);
  // Pins are memoized, so their actions keep one identity: typing a board name must not redraw 200 pins.
  const latestActions = useRef(actions);
  latestActions.current = actions;
  const [stableActions] = useState(() => Object.fromEntries(
    Object.keys(actions).map((name) => [name, (...args) => latestActions.current[name](...args)]),
  ));
  const sizes = pinSizes(items.map(pinShape), width, document.documentElement.clientHeight);

  const markAnalyzed = someUnanalyzed(items);

  return (
    <ul ref={listRef} role="list" className="flex flex-wrap items-start" style={{ gap: PIN_GAP }}>
      {items.map((item, index) => (
        <MoodBoardItemCard
          key={item.id}
          item={item}
          position={index + 1}
          width={sizes[index]?.width}
          height={sizes[index]?.height}
          onShape={learnShape}
          markAnalyzed={markAnalyzed}
          playing={playingItemId === item.id}
          extracting={extractingItemId === item.id}
          rendering={renderingItemId === item.id}
          leaveGuard={leaveGuard}
          {...stableActions}
        />
      ))}
    </ul>
  );
}
