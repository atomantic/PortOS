import { Ban, Star } from '../../icons';
import { ACTION } from './poolItems.js';

/** ★ Ingredient and ✕ Bad for one pool file, plus "Mark bad, keep in use" while a shot uses it. */
export default function PoolMarkButtons({ item, working, onToggle }) {
  return (
    <>
      <button type="button" disabled={working} onClick={() => onToggle('ingredient')} aria-pressed={item.mark === 'ingredient'}
        title="Good, not placed yet: keep it as an ingredient" className={`${ACTION} ${item.mark === 'ingredient' ? 'border-port-warning text-port-warning' : ''}`}>
        <Star size={14} aria-hidden="true" />Ingredient
      </button>
      <button type="button" disabled={working} onClick={(e) => onToggle('bad', { keepInUse: e.shiftKey || e.altKey })} aria-pressed={item.mark === 'bad'}
        title="Failed or unusable: clean it up later (Shift+click to keep in use)" className={`${ACTION} ${item.mark === 'bad' ? 'border-port-error text-port-error' : ''}`}>
        <Ban size={14} aria-hidden="true" />Bad
      </button>
      {item.inUseBy?.length > 0 && item.mark !== 'bad' && (
        <button type="button" disabled={working} onClick={() => onToggle('bad', { keepInUse: true })}
          title="Mark bad, keep in use without moving selections" className={`${ACTION} text-port-text-muted hover:text-port-text`}>
          Mark bad, keep in use
        </button>
      )}
    </>
  );
}
