// Keeps the current value of an optional Abuse Guard setting visible when its editor is closed.
import { ChevronDown } from '../icons';

export default function GuardDisclosure({ icon: Icon, title, value, children, ...props }) {
  return (
    <details className="group/guard-row min-w-0" {...props}>
      <summary className="flex cursor-pointer list-none items-center gap-2 py-2.5 pointer-coarse:min-h-11 text-sm text-port-text hover:text-port-accent [&::-webkit-details-marker]:hidden">
        <Icon size={16} aria-hidden="true" className="shrink-0 text-port-text-muted" />
        <span className="flex flex-1 min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1">
          <span className="font-medium">{title}</span>
          <span className="text-xs text-port-text-muted">{value}</span>
        </span>
        <ChevronDown size={14} aria-hidden="true" className="shrink-0 group-open/guard-row:rotate-180" />
      </summary>
      <div className="space-y-3 pb-3">{children}</div>
    </details>
  );
}
