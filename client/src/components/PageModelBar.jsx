/**
 * The page-level model picker: one horizontal provider > model > effort strip at the
 * top of a page, under its tabs and before any action that runs a model.
 *
 * Use when every model action on a page (write, generate, benchmark...) runs on the
 * same choice. The page owns the selection (usually `useProviderModels`) and passes
 * it to each action, so no section repeats its own picker. Props are forwarded to
 * `ProviderModelSelector`, laid out compact so the selects sit side by side and wrap
 * on narrow screens. See docs/UX_DESIGN_GUIDE.md section 3.
 */
import { Cpu } from './icons';
import ProviderModelSelector from './ProviderModelSelector';

export default function PageModelBar({ label = 'Model', ...selectorProps }) {
  return (
    <section aria-label={label} className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-port-border bg-port-card px-3 py-2">
      <span className="flex shrink-0 items-center gap-1.5 text-xs font-semibold text-gray-300">
        <Cpu className="h-4 w-4 text-port-accent" aria-hidden="true" /> {label}
      </span>
      <div className="min-w-0 flex-1">
        <ProviderModelSelector compact label="Provider" {...selectorProps} />
      </div>
    </section>
  );
}
