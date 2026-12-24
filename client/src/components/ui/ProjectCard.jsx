// The one card of the creative project libraries: a 16:10 picture and title that open the project, one line and a "…" menu.

import { Link } from '../../lib/router/index.js';
import OverflowMenu from './OverflowMenu.jsx';

/**
 * The title's link is stretched over the picture and strip, so the two are one link while controls a cover
 * carries (play, audio) stay outside the `<a>`; they only need `relative z-10` (or `absolute z-10`) to be
 * clickable. The menu and the inline confirmation sit outside the linked area.
 *
 * The picture box never changes shape: art taller than it is centred on black, not cropped. Without a
 * `cover` the card has no picture (a compact list). `menu` is `OverflowMenu` items and `menuRef` its
 * trigger; `linkProps` go to the title link; `children` are optional lines below `meta`; other props go
 * to the card element.
 */
export default function ProjectCard({ to, title, cover, strip, meta, pill, menu = [], menuRef, confirm, linkProps, children, ...rest }) {
  return (
    <article {...rest} className="flex h-full min-w-0 flex-col overflow-hidden rounded-xl border border-port-border bg-port-card transition-colors hover:border-port-accent/40">
      {confirm}
      <div className="relative">
        {cover && (
          <div data-project-picture className="always-dark relative flex aspect-[16/10] w-full items-center justify-center overflow-hidden bg-black [&_img]:h-full [&_img]:w-full [&_img]:object-contain [&_video]:h-full [&_video]:w-full [&_video]:object-contain">
            {cover}
          </div>
        )}
        {cover && pill && <div className="pointer-events-none absolute left-2 top-2 z-10 flex max-w-[calc(100%-1rem)] flex-wrap gap-1 rounded bg-port-card">{pill}</div>}
        {strip}
        <h3 className="px-3 pt-2 text-base font-medium">
          <Link to={to} title={title} {...linkProps}
            className="block truncate text-port-text after:absolute after:inset-0 hover:text-port-accent focus:outline-hidden focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-port-accent">
            {title}
          </Link>
        </h3>
      </div>
      <div className="mt-auto flex min-h-[44px] items-center gap-2 pl-3 pr-1">
        <div className="flex min-w-0 flex-1 items-center gap-1 text-xs text-port-text-muted">
          {typeof meta === 'string' ? <span className="truncate" title={meta}>{meta}</span> : meta}
        </div>
        {!cover && pill}
        <OverflowMenu label={`More actions for ${title}`} items={menu} triggerRef={menuRef} />
      </div>
      {children && <div className="min-w-0 space-y-1 px-3 pb-2 text-xs">{children}</div>}
    </article>
  );
}
