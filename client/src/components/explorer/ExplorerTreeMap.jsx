import { useEffect, useMemo, useRef } from 'react';
import { Link, useNavigate } from '../../lib/router/index.js';
import { Maximize2, Minimize2 } from '../icons';
import { exploreTreeLayout, exploreTreeNeighbor } from '../../../../server/lib/conceptExplorer/conceptExplorer.js';
import MediaImage from '../MediaImage';
import { exploreIconClass, explorePath, imageSrc } from './ExplorerParts';

const SIZES = { compact: { thumb: 44, gapX: 10, gapY: 26 }, large: { thumb: 88, gapX: 16, gapY: 40 } };
const PAD = 8;
const ARROWS = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
const typing = (target) => target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));

// The whole exploration as a map: every option under the one it came from.
// Click any image to move there; the arrow keys step to the parent, the first
// child and the siblings.
export default function ExplorerTreeMap({ nodes, focus, path, large, onToggleSize }) {
  const navigate = useNavigate();
  const scroller = useRef(null);
  const layout = useMemo(() => exploreTreeLayout(nodes), [nodes]);
  const { thumb, gapX, gapY } = large ? SIZES.large : SIZES.compact;
  const left = (x) => PAD + x * (thumb + gapX);
  const top = (y) => PAD + y * (thumb + gapY);
  const width = PAD * 2 + layout.columns * (thumb + gapX) - gapX;
  const height = PAD * 2 + layout.rows * (thumb + gapY) - gapY;
  const onPath = useMemo(() => new Set(path.map((step) => step.filename)), [path]);
  const focusCell = layout.cells.find((cell) => cell.node.filename === focus);
  const focusLeft = focusCell ? left(focusCell.x) : 0;
  const focusTop = focusCell ? top(focusCell.y) : 0;

  // Keep the picked image in view inside the map without scrolling the page.
  useEffect(() => {
    const box = scroller.current;
    if (!box) return;
    box.scrollTo({ left: focusLeft + thumb / 2 - box.clientWidth / 2, top: focusTop + thumb / 2 - box.clientHeight / 2 });
  }, [focusLeft, focusTop, thumb]);

  useEffect(() => {
    const onKey = (event) => {
      const direction = ARROWS[event.key];
      if (!direction || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || typing(event.target)) return;
      const next = exploreTreeNeighbor(nodes, focus, direction);
      if (!next) return;
      event.preventDefault();
      navigate(explorePath(next.filename));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [nodes, focus, navigate]);

  return (
    <section aria-label="Exploration tree" className="relative rounded-2xl border border-port-border bg-port-card/60">
      <div ref={scroller} className={`overflow-auto overscroll-contain ${large ? 'max-h-[50vh] lg:max-h-[72vh]' : 'max-h-56 md:max-h-72'}`}>
        <div className="relative mx-auto" style={{ width, height }}>
          <svg aria-hidden="true" width={width} height={height} className="absolute inset-0">
            {layout.edges.map((edge) => {
              const x1 = left(edge.x1) + thumb / 2; const y1 = top(edge.y1) + thumb;
              const x2 = left(edge.x2) + thumb / 2; const y2 = top(edge.y2);
              const mid = (y1 + y2) / 2;
              const lit = onPath.has(edge.from) && onPath.has(edge.to);
              return <path key={edge.to} d={`M${x1} ${y1} C${x1} ${mid} ${x2} ${mid} ${x2} ${y2}`} fill="none" strokeWidth={lit ? 2 : 1}
                className={lit ? 'stroke-port-accent' : 'stroke-port-border'} />;
            })}
          </svg>
          {layout.cells.map(({ node, x, y }) => {
            const current = node.filename === focus;
            const label = node.variation || node.note || node.idea || (y === 0 ? 'Starting point' : 'Option');
            return (
              <Link key={node.filename} to={explorePath(node.filename)} aria-label={label} title={label} aria-current={current ? 'true' : undefined}
                style={{ left: left(x), top: top(y), width: thumb, height: thumb }}
                className={`absolute overflow-hidden rounded-xl border-2 transition-opacity hover:opacity-100 focus:outline-none focus-visible:border-white ${
                  current ? 'border-port-accent opacity-100' : onPath.has(node.filename) ? 'border-port-accent/40 opacity-100' : 'border-transparent opacity-60'}`}>
                <MediaImage thumbnail src={imageSrc(node.filename)} alt="" loading="lazy" className="h-full w-full object-cover" />
              </Link>
            );
          })}
        </div>
      </div>
      <button type="button" onClick={onToggleSize} aria-pressed={large} aria-label={large ? 'Shrink the tree' : 'Enlarge the tree'} title={large ? 'Shrink the tree' : 'Enlarge the tree'}
        className={`${exploreIconClass} port-media-overlay absolute right-1 top-1 min-h-11 min-w-11`}>
        {large ? <Minimize2 size={16} aria-hidden="true" /> : <Maximize2 size={16} aria-hidden="true" />}
      </button>
    </section>
  );
}
