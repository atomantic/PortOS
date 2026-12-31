import { Copy } from '../icons';
import { copyToClipboard } from '../../lib/clipboard';
import { METHOD_STYLE } from './apiExplorerUtils';

export default function HttpOperationRow({ method, path, badges, summary, summaryMeta }) {
  const summaryText = [summary, summaryMeta]
    .filter((part) => typeof part === 'string' && part.trim() !== '')
    .join(' · ');

  return (
    <div className="bg-port-card px-3 py-2.5 hover:bg-port-border/20">
      <div className="flex items-start gap-2">
        <span className={`mt-0.5 w-16 shrink-0 rounded border px-1.5 py-0.5 text-center text-[11px] font-bold ${METHOD_STYLE[method] || 'text-port-text border-port-border'}`}>
          {method}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <code className="text-sm text-port-text break-all">{path}</code>
            {badges}
          </div>
          {summaryText && <p className="mt-1 text-xs text-port-text-muted">{summaryText}</p>}
        </div>
        <button
          type="button"
          onClick={() => copyToClipboard(`${method} ${path}`, 'Operation copied')}
          className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1.5 text-port-text-muted hover:text-port-text"
          aria-label={`Copy ${method} ${path}`}
        >
          <Copy size={13} />
        </button>
      </div>
    </div>
  );
}
