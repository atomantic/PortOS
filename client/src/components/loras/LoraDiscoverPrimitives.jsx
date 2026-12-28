import { Download, ExternalLink, Sparkles, Check, Search } from '../icons';
import BrailleSpinner from '../BrailleSpinner';

export function LoraSearchBar({
  query,
  onQueryChange,
  onSubmit,
  onClear,
  showClear = false,
  loading = false,
  placeholder,
  ariaLabel,
  clearTitle,
  beforeInput,
  afterInput,
}) {
  return (
    <form onSubmit={onSubmit} className="flex flex-wrap items-start gap-2 mb-3">
      {beforeInput}
      <div className="relative min-w-0 flex-1 basis-40 max-w-md">
        <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-600 pointer-events-none" />
        <input
          type="text"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          placeholder={placeholder}
          aria-label={ariaLabel}
          className="min-h-11 w-full bg-port-bg border border-port-border rounded pl-8 pr-3 py-1.5 text-xs text-gray-200 placeholder:text-gray-600"
        />
      </div>
      {afterInput}
      <button
        type="submit"
        disabled={loading}
        className="port-btn port-btn-primary min-h-11 px-3 text-xs"
      >
        {loading ? 'Searching…' : 'Search'}
      </button>
      {showClear && (
        <button
          type="button"
          onClick={onClear}
          className="min-h-11 px-3 rounded text-xs text-gray-400 hover:text-gray-200 border border-port-border"
          title={clearTitle}
        >
          Clear
        </button>
      )}
    </form>
  );
}

export function LoraCardGrid({ children }) {
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
      {children}
    </div>
  );
}

export function LoraLoadMoreButton({ onClick, loading = false }) {
  return (
    <div className="mt-3 flex justify-center">
      <button
        type="button"
        onClick={onClick}
        disabled={loading}
        className="text-xs text-gray-300 hover:text-white px-4 py-1.5 rounded border border-port-border hover:border-port-accent/40 disabled:opacity-50 flex items-center gap-1.5"
      >
        {loading ? <BrailleSpinner text="Loading…" /> : <><Download size={12} /> Load more</>}
      </button>
    </div>
  );
}

export function QuickInstallButton({
  installed = false,
  installing = false,
  disabled = false,
  installingLabel = 'Installing…',
  onClick,
  className = '',
}) {
  return (
    <div className={`flex items-center gap-2${className ? ` ${className}` : ''}`}>
      {installed ? (
        <button
          type="button"
          disabled
          className="flex-1 bg-port-success/20 text-port-success border border-port-success/30 px-3 py-1.5 rounded text-xs font-medium flex items-center justify-center gap-1"
        >
          <Check size={12} /> Installed
        </button>
      ) : (
        <button
          type="button"
          onClick={onClick}
          disabled={installing || disabled}
          className="port-studio-btn port-studio-btn-primary flex-1"
        >
          {installing ? installingLabel : 'Quick install'}
        </button>
      )}
    </div>
  );
}

export function LoraSuggestionCardShell({
  preview,
  title,
  badge,
  body,
  metadata,
  installAction,
  footerLink,
}) {
  return (
    <div className="bg-port-card border border-port-border rounded-lg overflow-hidden flex flex-col">
      {preview || (
        <div className="w-full h-64 bg-port-bg flex items-center justify-center text-gray-700">
          <Sparkles size={32} />
        </div>
      )}
      <div className="p-3 flex-1 flex flex-col gap-2">
        <div className="flex items-start justify-between gap-2">
          <h4 className="font-semibold text-white text-sm flex-1 break-words">{title}</h4>
          {badge}
        </div>
        {body}
        {metadata}
        {installAction}
        {footerLink && (
          <a
            href={footerLink.href}
            target="_blank"
            rel="noopener noreferrer"
            className="text-[10px] text-gray-500 hover:text-gray-300 inline-flex items-center gap-1 self-start"
            title={footerLink.title}
          >
            <ExternalLink size={11} /> {footerLink.label}
          </a>
        )}
      </div>
    </div>
  );
}
