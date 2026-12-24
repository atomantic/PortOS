import { Link } from '../../../lib/router/index.js';

const placeName = ({ label, title, role }) => [title || label, role].filter(Boolean).join(' · ');

/** On an unused card: where the file was a take, with a link there and a picture of what that place uses now. */
export default function UnusedNote({ places }) {
  if (!places.length) return <p className="text-[11px] text-port-text-muted">In no project</p>;
  return (
    <ul className="space-y-1 text-[11px]">
      {places.map((place) => (
        <li key={`${place.label}:${placeName(place)}:${place.by?.key}`} className="flex min-w-0 items-center gap-1.5">
          {place.by?.thumbnailUrl && <img src={place.by.thumbnailUrl} alt="Used there now" title="Used there now" loading="lazy" className="h-9 w-9 shrink-0 rounded object-cover" />}
          <span className="min-w-0 break-words">
            {place.href ? <Link to={place.href} className="text-port-accent hover:underline">{placeName(place)}</Link> : placeName(place)}
            {place.state === 'rejected' && <span className="text-port-text-muted"> · bad</span>}
          </span>
        </li>
      ))}
    </ul>
  );
}
