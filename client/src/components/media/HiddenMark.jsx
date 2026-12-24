import { EyeOff } from '../icons';

const LABEL = 'Hidden from Media History';

/** Tells a hidden item apart in a list that shows both, such as a collection. */
export default function HiddenMark() {
  return (
    <span role="img" aria-label={LABEL} title={LABEL} className="pointer-events-auto p-1 rounded-full port-media-overlay-strong port-media-overlay-item text-port-text">
      <EyeOff className="w-3 h-3" aria-hidden="true" />
    </span>
  );
}
