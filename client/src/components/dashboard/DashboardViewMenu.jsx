import { useState, useRef, useEffect } from 'react';
import { Link } from '../../lib/router/index.js';
import { ChevronDown, Columns3, Eye, LayoutGrid, Monitor } from '../icons';

export default function DashboardViewMenu({ canToggleDock, viewMode, onToggleViewMode }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  const btnRef = useRef(null);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e) => {
      if (!ref.current?.contains(e.target)) setOpen(false);
    };
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      setOpen(false);
      btnRef.current?.focus();
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div ref={ref} className="relative">
      <button
        ref={btnRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="port-studio-btn"
        title="View options"
        aria-label="Dashboard view options"
        aria-expanded={open}
      >
        <Eye size={13} aria-hidden="true" />
        <span className="max-sm:sr-only">View</span>
        <ChevronDown size={12} aria-hidden="true" />
      </button>

      {open && (
        <div
          role="group"
          aria-label="Dashboard view menu"
          className="absolute right-0 mt-1 w-48 max-w-[calc(100vw-1rem)] bg-port-card border border-port-border rounded-lg shadow-2xl overflow-hidden z-50"
        >
          <div className="py-1">
            {canToggleDock && (
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  onToggleViewMode();
                }}
                aria-pressed={viewMode === 'dock'}
                title={viewMode === 'dock' ? 'Switch to classic 12-column grid' : 'Switch to dockable split-pane workspace'}
                className="w-full text-left flex items-center gap-2 px-3 py-2 text-sm text-gray-300 hover:bg-white/5 hover:text-white min-h-[40px]"
              >
                {viewMode === 'dock' ? (
                  <LayoutGrid size={14} className="shrink-0" aria-hidden="true" />
                ) : (
                  <Columns3 size={14} className="shrink-0" aria-hidden="true" />
                )}
                <span>{viewMode === 'dock' ? 'Grid view' : 'Dock view'}</span>
              </button>
            )}
            <Link
              to="/ambient"
              onClick={() => setOpen(false)}
              title="Ambient display mode"
              className="w-full flex items-center gap-2 px-3 py-2 text-sm text-gray-300 hover:bg-white/5 hover:text-white min-h-[40px]"
            >
              <Monitor size={14} className="shrink-0" aria-hidden="true" />
              <span>Ambient</span>
            </Link>
          </div>
        </div>
      )}
    </div>
  );
}
