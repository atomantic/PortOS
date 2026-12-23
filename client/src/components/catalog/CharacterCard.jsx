import { useState } from 'react';
import { Link } from '../../lib/router/index.js';
import CatalogLockButton from './CatalogLockButton';
import CatalogImageAction from './CatalogImageAction';
import CardCover, { useCardCover } from './CardCover';
import OwnershipNote from './OwnershipNote';
import { ingredientPath, usageSummary } from '../../lib/creativeLibraries';

// headingLevel: the card name's heading rank. Callers pass the level that
// keeps the page outline stepping one level at a time (2 when no section
// heading above the grid, 3 under a story or kind heading).
export default function CharacterCard({ ingredient, to = null, onUpdated, actions = null, unavailable = false, headingLevel = 3 }) {
  const [locking, setLocking] = useState(false);
  const name = ingredient.name || '(untitled)';
  const [cover, onCover] = useCardCover(ingredient);
  const href = to || (ingredient.id ? ingredientPath(ingredient) : null);
  const role = typeof ingredient.payload?.role === 'string' ? ingredient.payload.role : '';
  const description = [ingredient.payload?.physicalDescription, ingredient.payload?.description].find(value => typeof value === 'string' && value) || 'No description yet.';
  const NameHeading = `h${headingLevel}`;
  const content = <>
    <CardCover src={cover} alt={name} />
    <div className="p-3 space-y-1 min-w-0">
      <NameHeading className="text-sm text-port-text font-semibold break-words">{name}</NameHeading>
      {role && <p className="text-xs text-port-accent line-clamp-2 break-words">{role}</p>}
      <OwnershipNote ingredient={ingredient} className="text-[11px] break-words" />
      <p className="text-xs text-port-text-muted line-clamp-3 break-words">{description}</p>
      <p className="text-[11px] text-port-text-muted break-words">{unavailable ? 'Catalog context unavailable' : usageSummary(ingredient.usage) || 'No linked containers'}</p>
      {ingredient.sharedIdentity?.writable === false && <p className="text-xs text-port-warning">Read-only shared identity</p>}
    </div>
  </>;
  return <li className="min-w-0 h-full">
    <article aria-label={`${name} character card`} className="flex flex-col h-full rounded-lg border border-port-border bg-port-card overflow-hidden hover:border-port-accent/60">
      {href ? <Link to={href} className="block flex-1 min-w-0" aria-label={`Open ${name}`}>{content}</Link> : <div className="flex-1 min-w-0">{content}</div>}
      <div className="border-t border-port-border p-2 space-y-2">
        {ingredient.id && <CatalogLockButton key={ingredient.id} record={ingredient} disabled={unavailable} onChanged={onUpdated} onPendingChange={setLocking} />}
        {ingredient.id && !actions && <CatalogImageAction ingredient={ingredient} disabled={unavailable || locking}
          onCover={onCover} />}
        {typeof actions === 'function' ? actions(locking) : actions}
      </div>
    </article>
  </li>;
}
