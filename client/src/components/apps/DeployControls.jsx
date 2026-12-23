import { Suspense, useState, useRef, useEffect, useId } from 'react';
import { Rocket, ChevronDown, Loader2 } from '../icons';
import BrailleSpinner from '../BrailleSpinner';
import { useEscLayer } from '../ui/Modal';
import usePopoverPosition from '../../hooks/usePopoverPosition';
import useFocusTrap from '../../hooks/useFocusTrap';
import { useAppDeploy } from './useAppDeploy';
import { lazyWithReload } from '../../lib/lazyWithReload';

const DeployPanel = lazyWithReload(() => import('./DeployPanel'));

const PLATFORM_FLAGS = new Set(['--ios', '--macos', '--watch', '--all']);

export default function DeployControls({ appId, appName }) {
  // Keep listening while the deploy UI is closed so another client's run can
  // still reattach and display its output.
  const deploy = useAppDeploy(appId);
  const { output, isDeploying, error, result, startDeploy, clearDeploy } = deploy;
  const [popover, setPopover] = useState(null);
  const [selectedFlags, setSelectedFlags] = useState([]);
  const [dismissed, setDismissed] = useState(false);
  const hasState = isDeploying || output.length > 0 || error || result;
  const isOpen = hasState && !dismissed;

  const deployRef = useRef(null);
  const optionsRef = useRef(null);
  const popoverId = useId();
  const activePopover = isDeploying ? null : popover;
  const { triggerRef, popoverRef, style, reposition } = usePopoverPosition({
    open: Boolean(activePopover),
    position: 'below',
    align: 'start',
    width: activePopover === 'confirm' ? 280 : 208,
    minWidth: 0,
    constrainHeight: true,
    contentDeps: [activePopover],
  });

  const isPositioned = Boolean(style);

  useFocusTrap(Boolean(activePopover && isPositioned), popoverRef, { isolateBackground: true });

  // The opener sits behind the isolated popover (inert) until it closes, so Esc
  // returns focus from an effect after the trap releases the background.
  const escReturnFocusRef = useRef(null);
  useEscLayer(Boolean(activePopover), () => {
    if (popoverRef.current?.contains(document.activeElement)) {
      escReturnFocusRef.current = (activePopover === 'options' ? optionsRef : deployRef).current;
    }
    setPopover(null);
  });

  useEffect(() => {
    const opener = escReturnFocusRef.current;
    if (activePopover || !opener) return;
    escReturnFocusRef.current = null;
    opener.focus();
  }, [activePopover]);

  useEffect(() => {
    if (!activePopover) return undefined;
    const dismissOutside = event => {
      if (triggerRef.current?.contains(event.target) || popoverRef.current?.contains(event.target)) return;
      setPopover(null);
    };
    window.addEventListener('pointerdown', dismissOutside);
    return () => window.removeEventListener('pointerdown', dismissOutside);
  }, [activePopover, triggerRef, popoverRef]);

  useEffect(() => {
    if (isDeploying) setPopover(null);
  }, [isDeploying]);

  // Pre-refactor, Esc always set dismissed=true (hide the modal, keep deploy
  // state intact so output reappears when re-opened). X / backdrop ran the
  // full handleClose which calls clearDeploy() once the deploy has finished.
  // The shared Modal dispatches Esc via onClose by default, which would call
  // clearDeploy after a finished deploy — losing the output. onEsc preserves
  // the original "Esc always hides, never clears" semantics.
  const handleEsc = () => setDismissed(true);

  const toggleFlag = (flag) => {
    setSelectedFlags(prev => {
      if (PLATFORM_FLAGS.has(flag)) {
        if (prev.includes(flag)) return prev.filter(f => f !== flag);
        return flag === '--all'
          ? [...prev.filter(f => !PLATFORM_FLAGS.has(f)), '--all']
          : [...prev.filter(f => f !== '--all'), flag];
      }
      return prev.includes(flag) ? prev.filter(f => f !== flag) : [...prev, flag];
    });
  };

  const handleDeploy = () => {
    if (isDeploying) {
      setDismissed(false);
    } else {
      setPopover('confirm');
    }
  };

  const confirmDeploy = () => {
    if (isDeploying) return;
    setPopover(null);
    setDismissed(false);
    startDeploy(selectedFlags);
  };

  const handleClose = () => {
    if (isDeploying) {
      // Hide the modal but keep state — deploy continues server-side.
      setDismissed(true);
    } else {
      // Deploy is finished; clear state so the panel resets.
      clearDeploy();
      setDismissed(false);
    }
  };

  return (
    <div ref={triggerRef} className="inline-flex">
      <div className="inline-flex rounded-lg overflow-hidden border border-port-border">
        <button
          ref={deployRef}
          onClick={handleDeploy}
          aria-expanded={isDeploying ? undefined : activePopover === 'confirm'}
          aria-controls={activePopover === 'confirm' && isPositioned ? popoverId : undefined}
          className="pointer-coarse:min-h-11 px-2 py-1 bg-port-accent-2/20 text-port-accent-2 hover:bg-port-accent-2/30 transition-colors flex items-center gap-1"
          title={isDeploying && dismissed ? 'Show deploy output' : undefined}
        >
          {isDeploying ? <Loader2 size={14} className="animate-spin" /> : <Rocket size={14} />}
          <span className="text-xs">
            {isDeploying ? (dismissed ? 'View deploy…' : 'Deploying…') : 'Deploy'}
          </span>
        </button>
        <button
          ref={optionsRef}
          onClick={() => setPopover(prev => prev === 'options' ? null : 'options')}
          aria-expanded={activePopover === 'options'}
          aria-controls={activePopover === 'options' && isPositioned ? popoverId : undefined}
          disabled={isDeploying}
          aria-label="Deploy options"
          className="port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 px-1 py-1 bg-port-accent-2/20 text-port-accent-2 hover:bg-port-accent-2/30 transition-colors disabled:opacity-50 border-l border-port-border"
        >
          <ChevronDown size={12} />
        </button>
      </div>
      {(activePopover || isOpen) && (
        <Suspense fallback={<BrailleSpinner text="Loading deploy" />}>
          <DeployPanel
            appName={appName}
            deploy={deploy}
            outputOpen={isOpen}
            onCloseOutput={handleClose}
            onEscapeOutput={handleEsc}
            popover={activePopover}
            popoverRef={popoverRef}
            popoverId={popoverId}
            style={style}
            reposition={reposition}
            deployRef={deployRef}
            selectedFlags={selectedFlags}
            onToggleFlag={toggleFlag}
            onRequestConfirm={handleDeploy}
            onConfirm={confirmDeploy}
            onCancel={() => setPopover(null)}
          />
        </Suspense>
      )}
    </div>
  );
}
