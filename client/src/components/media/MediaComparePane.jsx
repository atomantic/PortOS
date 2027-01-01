/**
 * The media-agnostic frame of one side of a compare view: a labelled section holding an aspect-ratio
 * stage for the caller's media, a status overlay, badges, warnings and actions. Music Video and Film
 * take compare and the Media History compare dialog all render their sides through it.
 *
 * `ratio` is the stage's width/height. `header` renders above the stage, `notes` under the badges.
 * `matched` stacks both sides in one grid cell (A/B toggle) and `hidden` hides the unfocused one while
 * keeping its media mounted so both decoders stay in step.
 */
export default function MediaComparePane({
  ariaLabel, header, title, badges = [], ratio, stageClassName = '', stageStyle, message, notes, actions,
  actionsClassName = '',
  hidden = false, matched = false, focused = false, children,
}) {
  return (
    <section aria-label={ariaLabel} aria-hidden={hidden || undefined} inert={hidden || undefined}
      className={`min-w-0 rounded-lg border bg-port-bg p-2 ${focused ? 'border-port-accent' : 'border-port-border'} ${matched ? 'col-start-1 row-start-1' : ''} ${hidden ? 'invisible' : ''}`}>
      {header}
      <div className={`relative mx-auto overflow-hidden rounded bg-black ${stageClassName}`}
        style={{ aspectRatio: ratio, maxWidth: `${48 * ratio}dvh`, ...stageStyle }}>
        {children}
        {message && (
          <div className="absolute inset-0 flex items-center justify-center bg-black p-2 text-center text-xs text-white">{message}</div>
        )}
      </div>
      {(title || badges.some(Boolean)) && (
        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
          {title && <strong>{title}</strong>}
          {badges.filter(Boolean).map((badge, index) => (
            <span key={index} className="max-w-full break-words rounded border border-port-border px-1.5 py-0.5 text-port-text-muted">{badge}</span>
          ))}
        </div>
      )}
      {notes && <div className="mt-1 space-y-1 text-xs text-port-warning">{notes}</div>}
      {actions && <div className={actionsClassName ? `mt-2 ${actionsClassName}` : 'mt-2 flex flex-wrap gap-2'}>{actions}</div>}
    </section>
  );
}
