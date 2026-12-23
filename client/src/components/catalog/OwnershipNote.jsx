// Which universe owns a catalog record. Belonging to none is the normal state
// and renders nothing; only competing owners are a warning.
export default function OwnershipNote({ ingredient, className = '' }) {
  if (ingredient.ownershipStatus === 'conflict') {
    return <span className={`block text-port-warning ${className}`}>Conflicting owners — review required</span>;
  }
  if (!ingredient.owningUniverse) return null;
  return <span className={`block text-port-text-muted ${className}`}>Universe: {ingredient.owningUniverse.name}</span>;
}
