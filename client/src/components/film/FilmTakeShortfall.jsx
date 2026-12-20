import { deliveryShortfallChips } from '../../lib/deliveryShortfall.js';

/** The "asked / delivered" chips for a Film take whose file came back short of its request; nothing for a clean one. */
export default function FilmTakeShortfall({ shortfall, className = '' }) {
  const chips = deliveryShortfallChips(shortfall);
  if (!chips.length) return null;
  return (
    <span className={`flex flex-wrap gap-1 ${className}`}>
      {chips.map((chip) => (
        <span key={chip} className="break-words text-[10px] text-port-warning" data-testid="film-take-delivery-shortfall">{chip}</span>
      ))}
    </span>
  );
}
