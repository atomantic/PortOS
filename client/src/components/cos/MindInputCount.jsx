export function overMindLimit(value, limit) {
  return !Number.isInteger(limit) || value.length > limit;
}

export default function MindInputCount({ value, limit }) {
  return <span className={`block text-xs ${overMindLimit(value, limit) ? 'text-port-error' : 'text-port-text-muted'}`}>{value.length} / {Number.isInteger(limit) ? limit : 'limit unavailable'}{overMindLimit(value, limit) && (Number.isInteger(limit) ? ' — over limit' : ' — unable to submit until limits load')}</span>;
}
