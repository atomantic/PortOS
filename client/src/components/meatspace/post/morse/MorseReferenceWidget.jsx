import { Eraser } from '../../../icons';
import { MORSE_REFERENCE_VIEWS as REFERENCE_VIEWS } from '../trainerModes';
import { isPressKey } from '../../../../lib/a11yKeyboard.js';
import {
  MORSE_ENTRIES,
  MORSE_BY_LENGTH,
  MORSE_TREE_LAYOUT,
  TREE_SLOT_W,
  TREE_ROW_H,
  isNodeOnPath,
} from './morseData';

// Nodes are SVG (not absolutely-positioned divs) so the whole tree lives in one
// `viewBox` and scales with its container — at the tree tab's full-width desktop
// layout every one of the 41 characters is on screen at once instead of hiding
// behind a horizontal scrollbar.
function TreeNodeLabel({ x, depth, node, currentPath }) {
  const { matched, onPath } = isNodeOnPath(node, currentPath);
  const display = node.char || (node.code === '' ? '·' : '');
  const cx = x * TREE_SLOT_W + TREE_SLOT_W / 2;
  const cy = depth * TREE_ROW_H + TREE_ROW_H / 2;
  const label = display || '·';
  const boxW = label.length * 7 + 8;
  return (
    <g title={node.code || 'start'}>
      <rect
        x={cx - boxW / 2}
        y={cy - 9}
        width={boxW}
        height={18}
        rx={3}
        className={matched ? 'fill-port-accent' : 'fill-port-bg'}
      />
      <text
        x={cx}
        y={cy}
        textAnchor="middle"
        dominantBaseline="central"
        fontSize={11}
        fontWeight={matched ? 700 : 400}
        className={`font-mono ${
          matched ? 'fill-port-on-accent' :
          onPath ? 'fill-port-accent' :
          display ? 'fill-port-text' : 'fill-port-text-muted'
        }`}
      >
        {label}
      </text>
    </g>
  );
}

function TreeView({ currentPath, mode }) {
  const { nodes, edges, width, maxDepth } = MORSE_TREE_LAYOUT;
  const pixelWidth = width * TREE_SLOT_W;
  const pixelHeight = (maxDepth + 1) * TREE_ROW_H;

  return (
    <div>
      <div className="flex items-center justify-between text-[10px] uppercase tracking-wide text-gray-500 mb-2">
        <span>← dah</span>
        <span>start</span>
        <span>dit →</span>
      </div>
      <div className="pb-1">
        {/* Capped at its natural pixel size so a wide viewport doesn't blow the
            glyphs up; below that it shrinks to fit rather than overflowing. */}
        <svg
          className="block mx-auto w-full h-auto"
          style={{ maxWidth: pixelWidth }}
          viewBox={`0 0 ${pixelWidth} ${pixelHeight}`}
          role="img"
          aria-label="Morse code decoding tree"
        >
          {edges.map((e, i) => {
            const highlighted = currentPath.length > 0 && currentPath.startsWith(e.childCode);
            return (
              <line
                key={i}
                x1={e.x1 * TREE_SLOT_W + TREE_SLOT_W / 2}
                y1={e.y1 * TREE_ROW_H + TREE_ROW_H / 2}
                x2={e.x2 * TREE_SLOT_W + TREE_SLOT_W / 2}
                y2={e.y2 * TREE_ROW_H + TREE_ROW_H / 2}
                className={highlighted ? 'stroke-port-accent' : 'stroke-port-border'}
                strokeWidth={highlighted ? 2 : 1}
              />
            );
          })}
          {nodes.map(({ x, depth, node }) => (
            <TreeNodeLabel key={node.code} x={x} depth={depth} node={node} currentPath={currentPath} />
          ))}
        </svg>
      </div>
      <p className="text-[10px] text-gray-500 mt-3">
        {mode === 'send'
          ? "Tap or hold space to key. The path you're on lights up."
          : 'Reference only — start a Send drill to see your live keying path.'}
      </p>
    </div>
  );
}

function LengthView({ currentPath }) {
  const lengths = Object.keys(MORSE_BY_LENGTH).map(Number).sort((a, b) => a - b);
  return (
    <div className="space-y-3">
      {lengths.map((len) => (
        <div key={len}>
          <div className="text-[10px] uppercase tracking-wide text-gray-500 mb-1">
            {len} symbol{len > 1 ? 's' : ''}
          </div>
          <div className="grid grid-cols-3 gap-x-3 gap-y-1 text-sm">
            {MORSE_BY_LENGTH[len].map(([ch, code]) => {
              const matched = code === currentPath;
              return (
                <div key={ch} className="flex items-center gap-2">
                  <span className={`font-mono w-4 ${matched ? 'text-port-accent font-bold' : 'text-white'}`}>{ch}</span>
                  <span className={`font-mono text-xs ${matched ? 'text-port-accent' : 'text-gray-500'}`}>{code}</span>
                </div>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

function ListView({ currentPath }) {
  return (
    <div className="grid grid-cols-3 gap-x-3 gap-y-1.5 text-sm">
      {MORSE_ENTRIES.map(([ch, code]) => {
        const matched = code === currentPath;
        return (
          <div key={ch} className="flex items-center gap-2">
            <span className={`font-mono w-4 ${matched ? 'text-port-accent font-bold' : 'text-white'}`}>{ch}</span>
            <span className={`font-mono text-xs ${matched ? 'text-port-accent' : 'text-port-accent/60'}`}>{code}</span>
          </div>
        );
      })}
    </div>
  );
}

export function KeyPad({ keying }) {
  return (
    <div className="bg-port-card border border-port-border rounded-lg p-4 space-y-3">
      <div className="flex items-center justify-between">
        <div className="text-xs font-medium text-gray-400 uppercase tracking-wide">Practice Key</div>
        <button
          onClick={keying.clear}
          className="flex items-center gap-1 text-[11px] text-gray-500 hover:text-port-error transition-colors pointer-coarse:min-h-11 pointer-coarse:px-2"
        >
          <Eraser size={11} /> Clear
        </button>
      </div>
      {/* Space on a focused button belongs to the browser (useKeyCapture stands
          down for it), so the pad has to key on its OWN key events — otherwise
          tapping it once with the mouse would leave focus here and make the
          spacebar dead, on the very control labelled "TAP / HOLD SPACE".
          preventDefault suppresses the native click-on-keyup too, so one press
          is one press. */}
      <button
        type="button"
        onMouseDown={keying.beginPress}
        onMouseUp={keying.endPress}
        onMouseLeave={keying.endPress}
        onTouchStart={(e) => { e.preventDefault(); keying.beginPress(); }}
        onTouchEnd={(e) => { e.preventDefault(); keying.endPress(); }}
        onKeyDown={(e) => {
          if (!isPressKey(e)) return;
          e.preventDefault();
          if (!e.repeat) keying.beginPress();
        }}
        onKeyUp={(e) => {
          if (!isPressKey(e)) return;
          e.preventDefault();
          keying.endPress();
        }}
        className={`w-full select-none py-6 rounded-lg border-2 font-mono text-base transition-colors ${
          keying.pressing ? 'border-port-accent bg-port-accent/20 text-port-accent' : 'border-port-border bg-port-bg text-gray-400 hover:border-port-accent'
        }`}
      >
        {keying.pressing ? '▮ KEYING' : 'TAP / HOLD SPACE'}
      </button>
      <p className="text-[10px] text-gray-500 text-center">
        Tap short for ·, hold for —. Your decoded text appears in the drill.
      </p>
    </div>
  );
}

export default function MorseReferenceWidget({ keying, mode, view, setView }) {
  // Only show the in-progress key path in Send mode — in Copy mode the right
  // widget is a passive cheat-sheet, not live feedback for the user.
  const currentPath = mode === 'send' ? keying.pattern : '';

  // The tree needs the whole page width to render all 41 characters legibly, so
  // it stacks under the drill instead of sharing the sticky side column.
  const sideColumn = view !== 'tree';

  return (
    <div className={`space-y-4 ${sideColumn ? 'xl:sticky xl:top-4 xl:self-start' : 'min-w-0'}`}>
      <div className="bg-port-card border border-port-border rounded-lg overflow-hidden">
        <div className="flex border-b border-port-border">
          {REFERENCE_VIEWS.map((v) => {
            const Icon = v.icon;
            const active = view === v.id;
            return (
              <button
                key={v.id}
                onClick={() => setView(v.id)}
                className={`flex-1 flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium transition-colors ${
                  active ? 'bg-port-bg text-port-accent' : 'text-gray-400 hover:text-white'
                }`}
              >
                <Icon size={12} />
                {v.label}
              </button>
            );
          })}
        </div>
        <div className="p-4">
          {view === 'tree' && <TreeView currentPath={currentPath} mode={mode} />}
          {view === 'length' && <LengthView currentPath={currentPath} />}
          {view === 'list' && <ListView currentPath={currentPath} />}
        </div>
      </div>

      {mode === 'send' && <KeyPad keying={keying} />}
    </div>
  );
}
