import { useState } from 'react';
import { placedBox, tippedSize } from '../../../../server/lib/worldBuilder/sceneBoxes.js';
import usePointerDrag from '../../hooks/usePointerDrag.js';

const ARROWS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] };
const [STEP_M, FAR_STEP_M] = [0.05, 0.5];
// How much the map shows of the open air. A place up to twice as big is shown whole; on a beach of 60 m, things a meter
// apart would lie on each other.
const OPEN_AIR_M = 10;
// The space around what the map shows.
const MARGIN = 0.06;
// The map's longer side in its own units: about a pixel each, so the page's focus ring fits what it is around.
const LONG_SIDE = 512;
const COLORS = { error: 'fill-port-error/10 stroke-port-error', warning: 'fill-port-warning/10 stroke-port-warning', none: 'fill-port-card stroke-port-text-muted' };

const cm = (n) => Math.max(-1000, Math.min(1000, Math.round(n * 100) / 100));
const shifted = ([x, y, z], dx, dy) => [dx ? cm(x + dx) : x, dy ? cm(y + dy) : y, z];
/** Where something stands, in words: "0.35 m right, 1.2 m back". */
const placeText = ([x, y]) => `${Math.abs(cm(x))} m ${x < 0 ? 'left' : 'right'}, ${Math.abs(cm(y))} m ${y < 0 ? 'front' : 'back'}`;

const around = ([x, y], wide, deep) => ({ min: [x - wide / 2, y - deep / 2], max: [x + wide / 2, y + deep / 2] });
const boxOf = (boxes) => ({ min: [0, 1].map((i) => Math.min(...boxes.map(({ min }) => min[i]))), max: [0, 1].map((i) => Math.max(...boxes.map(({ max }) => max[i]))) });

/**
 * What the map shows, in meters: the `whole` room or place, or without it the open air around the things, and every
 * thing. While the map is open it only gets wider, so what moves is the thing and not the ground.
 */
function useView(whole, boxes) {
  const [seen, setSeen] = useState(() => {
    const things = boxOf(boxes.length ? boxes : [around([0, 0], 0, 0)]);
    return whole || around([0, 1].map((i) => (things.min[i] + things.max[i]) / 2), OPEN_AIR_M, OPEN_AIR_M);
  });
  const now = boxOf([seen, ...boxes, ...(whole ? [whole] : [])]);
  if ([0, 1].some((i) => now.min[i] < seen.min[i] || now.max[i] > seen.max[i])) setSeen(now);
  const [wide, deep] = [0, 1].map((i) => now.max[i] - now.min[i]);
  const margin = MARGIN * Math.max(wide, deep);
  return { left: now.min[0] - margin, back: now.max[1] + margin, width: wide + 2 * margin, depth: deep + 2 * margin };
}

/** A door or window as the part of the wall it takes: `[x1, y1, x2, y2]`. */
function openingLine({ widthM, depthM }, { wall, offsetM, widthM: wide }) {
  const [from, to] = [offsetM - wide / 2, offsetM + wide / 2];
  const side = wall === 'left' ? -widthM / 2 : widthM / 2;
  return wall === 'back' ? [from, -depthM / 2, to, -depthM / 2] : [side, -from, side, -to];
}

function MapItem({ item: { asset, place, number, severity }, view, zoom, selected, disabled, onSelect, onMove }) {
  const { value, handlers } = usePointerDrag({
    // The drawing keeps its shape in its box, so the tighter side sets its scale.
    resolve: ({ dx, dy, frame }) => {
      const perPixel = Math.max(view.width / frame.width, view.depth / frame.height);
      return shifted(place.position, dx * perPixel, -dy * perPixel);
    },
    onDrop: onMove,
    canStart: () => !disabled,
    frameOf: (element) => element.ownerSVGElement,
  });
  const at = value ?? place.position;
  const { x: wide, y: deep } = tippedSize(asset.sizeMeters, place.tip);
  const front = Math.min(wide, deep) / 4;
  const onKeyDown = (event) => {
    const way = ARROWS[event.key];
    if (!way || disabled || event.ctrlKey || event.metaKey || event.altKey) return;
    event.preventDefault();
    const step = event.shiftKey ? FAR_STEP_M : STEP_M;
    onMove(shifted(place.position, way[0] * step, way[1] * step));
  };
  // `block`: an inline element takes no `touch-action`, and a finger would scroll the page.
  return (
    <g role="button" tabIndex={disabled ? -1 : 0} aria-pressed={selected} aria-disabled={disabled} aria-label={`${asset.name}: ${placeText(at)}`}
      transform={`translate(${at[0] * zoom} ${-at[1] * zoom})`} className={`block touch-none ${disabled ? '' : 'cursor-move'} ${COLORS[severity ?? 'none']}`}
      {...handlers} onPointerDown={(event) => { onSelect(); handlers.onPointerDown(event); }} onFocus={onSelect} onKeyDown={onKeyDown}>
      <title>{asset.name}</title>
      <g transform={`rotate(${-place.rotationDeg}) scale(${zoom})`}>
        {/* A wider edge that is not seen makes something small easy to take. */}
        <rect x={-wide / 2} y={-deep / 2} width={wide} height={deep} fill="none" stroke="none" strokeWidth={24} vectorEffect="non-scaling-stroke" pointerEvents="all" />
        <rect x={-wide / 2} y={-deep / 2} width={wide} height={deep} strokeWidth={selected ? 3 : 1.5} vectorEffect="non-scaling-stroke" className={selected && !severity ? 'fill-port-accent/20 stroke-port-accent' : ''} />
        {!place.tip && <path d={`M ${-front} ${deep / 2 - front} H ${front} L 0 ${deep / 2} Z`} stroke="none" className="fill-port-text-muted" />}
      </g>
      <text fontSize={18} textAnchor="middle" dominantBaseline="central" paintOrder="stroke" strokeWidth={4} className="pointer-events-none select-none fill-port-text stroke-port-bg">{number}</text>
    </g>
  );
}

/**
 * The scene from above, back wall at the top: each model is a box of its measured size with its front marked. Drag one, or
 * step it with the arrow keys. `items` are the placed models `{ asset, place, number, severity }`; `onMove(slug, position)`.
 */
export default function WorldPlacementsMap({ room, items, selected, disabled, onSelect, onMove, describedBy }) {
  const floor = room.outdoors && !room.shell ? null : around([0, 0], room.widthM, room.depthM);
  const whole = room.outdoors && Math.max(room.widthM, room.depthM) > 2 * OPEN_AIR_M ? null : floor;
  const view = useView(whole, items.map(({ asset, place }) => placedBox(asset, place)));
  const zoom = LONG_SIDE / Math.max(view.width, view.depth);
  const chosen = items.find(({ asset }) => asset.slug === selected);
  const area = ({ asset: { sizeMeters } }) => sizeMeters.x * sizeMeters.y;
  return (
    <div className="max-w-lg text-center text-xs text-port-text-muted">
      <p aria-hidden="true">Back</p>
      <svg role="group" aria-label="The scene from above" aria-describedby={describedBy} viewBox={[view.left, -view.back, view.width, view.depth].map((n) => n * zoom).join(' ')}
        className="my-1 block max-h-[50vh] w-full rounded border border-port-border bg-port-bg" style={{ aspectRatio: `${view.width} / ${view.depth}` }}>
        <g transform={`scale(${zoom})`}>
          {floor && (
            <rect x={-room.widthM / 2} y={-room.depthM / 2} width={room.widthM} height={room.depthM} strokeWidth={2} vectorEffect="non-scaling-stroke" className="fill-port-card/40 stroke-port-border" />
          )}
          {!room.outdoors && !room.shell && (room.openings || []).map((opening, i) => {
            const [x1, y1, x2, y2] = openingLine(room, opening);
            return <line key={i} x1={x1} y1={y1} x2={x2} y2={y2} strokeWidth={6} vectorEffect="non-scaling-stroke" className="stroke-port-text-muted"><title>{opening.kind}</title></line>;
          })}
        </g>
        {/* What is small lies on top, so it can be taken from a table. */}
        {items.toSorted((a, b) => area(b) - area(a)).map((item) => (
          <MapItem key={item.asset.slug} item={item} view={view} zoom={zoom} selected={item === chosen} disabled={disabled}
            onSelect={() => onSelect(item.asset.slug)} onMove={(position) => onMove(item.asset.slug, position)} />
        ))}
      </svg>
      <p aria-hidden="true">Front, where the camera stands</p>
      <p role="status" className="mt-1 min-h-4 text-port-text">{chosen && `${chosen.asset.name}: ${placeText(chosen.place.position)}`}</p>
    </div>
  );
}
