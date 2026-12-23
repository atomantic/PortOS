/** A Learn card's color. Named by its hex value: the color's name is the answer. */
export default function ColorSwatch({ color, className = '' }) {
  return (
    <span role="img" aria-label={`Color ${color}`} style={{ backgroundColor: color }}
      className={`inline-block shrink-0 rounded border border-port-border ${className}`} />
  );
}
