import { ChevronDown } from '../../icons';

export default function ConfigSection({ id, icon: Icon, title, description, children }) {
  return (
    <section aria-labelledby={id} className="rounded-lg border border-port-border bg-port-card">
      <details className="group/section">
        <summary className="cursor-pointer list-none rounded-lg hover:bg-port-border/30">
          <h3 id={id} aria-labelledby={`${id}-title`} className="flex items-center gap-3 p-3">
            <Icon size={17} aria-hidden="true" className="shrink-0 text-port-accent" />
            <span className="min-w-0 flex-1">
              <span id={`${id}-title`} className="block text-sm font-semibold text-port-text">{title}</span>
              <span className="block text-xs font-normal text-port-text-muted">{description}</span>
            </span>
            <ChevronDown size={16} aria-hidden="true" className="shrink-0 group-open/section:rotate-180" />
          </h3>
        </summary>
        <div className="space-y-3 border-t border-port-border p-3">{children}</div>
      </details>
    </section>
  );
}
