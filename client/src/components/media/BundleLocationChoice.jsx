/** Whether a project bundle still says where its clips and photos were filmed, with the words for each answer. */
import { Link } from '../../lib/router/index.js';

export const bundleDownloadHref = (href, omitLocations) => (omitLocations ? `${href}?locations=omit` : href);

export default function BundleLocationChoice({ checked, onChange }) {
  return (
    <div className="my-2 text-xs">
      <label className="flex min-h-7 items-center gap-1.5 text-port-text pointer-coarse:min-h-11">
        <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} />
        <span>Leave out filming locations</span>
      </label>
      <p className="text-port-text-muted">
        {checked
          ? <>Clips, photos and songs that name a place go in as copies without it, and without the recording date and camera tags. Your library does not change. Clips and songs need FFmpeg (<Link className="underline" to="/settings/software">Settings → Software</Link>).</>
          : 'Phone clips and photos keep the place where they were filmed. That is right for your own computers. Leave it out for someone else.'}
      </p>
    </div>
  );
}
