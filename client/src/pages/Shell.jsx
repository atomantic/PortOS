import ExecutionOptionsAttribution from '../components/providers/ExecutionOptionsAttribution.jsx';
import { useEffect, useRef, useState, useCallback } from 'react';
import { RefreshCw, Power, PowerOff, FolderOpen, ChevronDown, Bot, Maximize2, Minimize2 } from '../components/icons';
import { getApps } from '../services/apiApps.js';
import ListLoadError from '../components/ui/ListLoadError';
import useListResource from '../hooks/useListResource';
import { getProviders } from '../services/apiProviders.js';
import { readClipboard } from '../lib/clipboard';
import useClickOutside from '../hooks/useClickOutside';
import useEscapeKey from '../hooks/useEscapeKey';
import useTerminalFullscreen from '../hooks/useTerminalFullscreen';
import { useShellSession, MAX_SESSIONS } from '../components/shell/useShellSession';
import TerminalHotKeys from '../components/shell/TerminalHotKeys';
import ShellSessionTabs from '../components/shell/ShellSessionTabs';
import ShellProviderLauncher from '../components/shell/ShellProviderLauncher';
import InfoTooltip from '../components/ui/InfoTooltip';
import Kbd from '../components/ui/Kbd';
import { useInstanceFeatures } from '../hooks/useInstanceFeatures.js';
import { useLocation } from '../lib/router/index.js';
import ShellSourceSwitch from '../components/shell/ShellSourceSwitch';
import ItermShellView from '../components/shell/ItermShellView';
import { visibleQuickCommands } from '../components/shell/quickCommands';

// `/shell` + `/shell/:sessionId` are PortOS PTY shells; `/shell/iterm` +
// `/shell/iterm/:itermSessionId` are the iTerm2 view (#8114). Two separate
// views, each with its own hook, so the PortOS one never lists, auto-starts or
// navigates while the iTerm2 view is open, and vice versa.
const isItermShellPath = (pathname) => pathname === '/shell/iterm' || pathname.startsWith('/shell/iterm/');

async function fetchAppFolders() {
  const apps = await getApps({ silent: true });
  return (apps || [])
    .filter(app => app.repoPath)
    .map(app => ({ name: app.name, path: app.repoPath }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export default function Shell() {
  const { pathname } = useLocation();
  return isItermShellPath(pathname) ? <ItermShellView /> : <PortosShellView />;
}

function PortosShellView() {
  const { isFeatureEnabled } = useInstanceFeatures();
  // Fullscreen promotes the terminal to a fixed overlay above the sidebar, hiding
  // the stacked toolbars so the TUI gets the whole viewport — the key mobile win
  // where the header/tabs/quick-commands otherwise eat most of the screen.
  const [isFullscreen, setIsFullscreen] = useState(false);
  const { items: appFolders, state: appFoldersState, error: appFoldersError, retry: retryAppFolders } = useListResource(fetchAppFolders);
  const [providers, setProviders] = useState({ list: [], loading: false });
  const providersRequestedRef = useRef(false);
  const [folderDropdownOpen, setFolderDropdownOpen] = useState(false);
  const [showPasteInput, setShowPasteInput] = useState(false);
  const pasteInputRef = useRef(null);
  const dropdownRef = useRef(null);
  const folderTriggerRef = useRef(null);

  // All socket/session/terminal state + the attach/detach lifecycle live in the hook.
  const {
    terminalRef,
    connected,
    hostControlForbidden,
    sessions,
    activeSessionId,
    interactiveCount,
    liveRunCount,
    isLiveRun,
    emitShellInput,
    sendImage,
    sendCommand,
    sendCd,
    sendCtrlB,
    sendCtrlC,
    sendEsc,
    sendAltM,
    sendNavKey,
    scrollPage,
    restartSession,
    stopSession,
    startNewSession,
    launchProvider,
    switchToSession,
    killOtherSession,
  } = useShellSession({ isFullscreen });

  // The launch menu's source of truth, loaded on the first open rather than at
  // mount: `/api/providers` is the biggest payload this page could pull and most
  // Shell visits are plain terminal work that never opens the menu. State lives
  // on the page, not in the launcher, because the launcher unmounts on every
  // fullscreen toggle and would otherwise refetch each time.
  //
  // `silent` — the page is usable without it; the menu just says there's nothing
  // to launch, and a toast would land on top of the terminal.
  const loadProviders = useCallback(() => {
    if (providersRequestedRef.current) return;
    providersRequestedRef.current = true;
    setProviders(prev => ({ ...prev, loading: true }));
    getProviders({ silent: true })
      .then(res => setProviders({ list: res?.providers || [], loading: false }))
      .catch(err => {
        console.warn('fetch providers:', err?.message ?? String(err));
        // Re-armed, so the next open retries rather than showing an empty menu forever.
        providersRequestedRef.current = false;
        setProviders({ list: [], loading: false });
      });
  }, []);

  const closeFolderDropdown = useCallback(() => setFolderDropdownOpen(false), []);
  useClickOutside(dropdownRef, folderDropdownOpen, closeFolderDropdown);
  useEscapeKey(folderDropdownOpen, () => {
    closeFolderDropdown();
    folderTriggerRef.current?.focus();
  });

  const handlePaste = useCallback(async () => {
    const text = await readClipboard();
    if (text == null) { setShowPasteInput(true); return; }
    if (text) emitShellInput(text);
  }, [emitShellInput]);

  const handlePasteInputEvent = useCallback((e) => {
    e.preventDefault();
    const text = e.clipboardData?.getData('text');
    if (text) emitShellInput(text);
    setShowPasteInput(false);
  }, [emitShellInput]);

  useEffect(() => {
    if (showPasteInput) pasteInputRef.current?.focus();
  }, [showPasteInput]);

  // The two toolbars render the same hot-key strip with the same props and
  // differ only in which way its popover opens; spread one object so a new prop
  // reaches both.
  const hotKeyProps = {
    sendCtrlB, sendCtrlC, sendEsc, sendAltM, handlePaste, sendNavKey, scrollPage,
    showPasteInput, setShowPasteInput, pasteInputRef, handlePasteInputEvent, sendImage,
  };

  const { containerRef, toggleRef } = useTerminalFullscreen(isFullscreen, () => setIsFullscreen(false));

  const statusLabel = connected ? 'Connected' : 'Disconnected';

  return (
    <div ref={containerRef}
      role={isFullscreen ? 'dialog' : undefined}
      aria-modal={isFullscreen ? 'true' : undefined}
      aria-label={isFullscreen ? 'Terminal fullscreen view' : undefined}
      className={isFullscreen
      ? 'fixed inset-0 z-[70] flex flex-col bg-port-bg p-2'
      // Deliberately tighter than the app-wide `p-4 md:p-6` mobile gutter: every
      // pixel here is a terminal row/column. `gap` (not per-child `mb-*`) owns the
      // vertical rhythm so the tab strip doesn't bake page spacing into itself.
      : 'h-full flex flex-col gap-2 md:gap-3 p-2 md:p-6'}>
      {appFoldersError && <ListLoadError what="app folders" error={appFoldersError} onRetry={retryAppFolders} />}
      {/* Header (hidden in fullscreen — the compact bottom bar takes over) */}
      {!isFullscreen && (
      // Phones give actions their own row. Metadata and actions can wrap
      // independently; wider containers share a row whenever both groups fit.
      <div className="flex flex-wrap items-center gap-2 min-w-0 shrink-0">
        <h1 className="text-xl font-semibold text-white min-w-0 truncate">Shell</h1>
        <ShellSourceSwitch source="portos" />
        <div
          role="status"
          aria-live="polite"
          className={`flex items-center gap-2 shrink-0 text-sm px-2 py-1 rounded ${
            connected ? 'text-port-success sm:bg-port-success/20' : 'text-gray-400 sm:bg-gray-500/20'
          }`}
        >
          <div aria-hidden="true" className={`w-2 h-2 rounded-full ${connected ? 'bg-port-success' : 'bg-gray-500'}`} />
          {/* The sr-only twin keeps the state announced when only the dot shows. */}
          <span className="hidden sm:inline">{statusLabel}</span>
          <span className="sr-only sm:hidden">{statusLabel}</span>
        </div>
        {interactiveCount > 0 && (
          <span className="hidden sm:inline text-xs text-gray-500 font-mono shrink-0">{interactiveCount}/{MAX_SESSIONS}</span>
        )}
        {liveRunCount > 0 && (
          <span className="flex items-center gap-1 text-xs shrink-0">
            <span className="flex items-center gap-1 text-port-accent font-mono">
              <Bot size={12} />
              {liveRunCount} live
            </span>
            {/* The only surviving home for the live-run explainer the banner used
                to carry — a `title` tooltip is unreachable by touch and keyboard,
                which is most of this page's audience. Costs no vertical space, and
                sits outside the `font-mono` span so the prose isn't monospaced.
                Opens downward: this row is at the top of a clipped full-width main. */}
            <InfoTooltip label="About live TUI runs" align="end" placement="below" width={240}>
              {liveRunCount} live TUI run{liveRunCount > 1 ? 's' : ''}. Open one to watch it — you can type to
              answer or correct it, or Stop to end it. It won't idle-close while you have it open.
            </InfoTooltip>
          </span>
        )}
        <div role="group" aria-label="Session controls" className="flex flex-wrap items-center gap-2 w-full max-w-full sm:w-auto sm:ml-auto">
          <button
            onClick={() => setIsFullscreen(true)}
            ref={toggleRef}
            className="flex items-center gap-1.5 px-2.5 py-2 bg-port-card hover:bg-port-border text-gray-300 hover:text-white rounded-lg text-sm transition-colors border border-port-border min-h-[44px] min-w-[44px] shrink-0"
            title="Fullscreen terminal"
            aria-label="Fullscreen terminal"
          >
            <Maximize2 size={16} />
            <span className="hidden sm:inline">Fullscreen</span>
          </button>
          {/* Restart (kill + new shell) is meaningless for a TUI-run view. */}
          {connected && !isLiveRun && (
            <button
              onClick={restartSession}
              className="flex items-center gap-1.5 px-2.5 py-2 bg-port-card hover:bg-port-border text-gray-300 hover:text-white rounded-lg text-sm transition-colors border border-port-border min-h-[44px] min-w-[44px] shrink-0"
              title="Restart session (kill + new)"
            >
              <RefreshCw size={16} />
              <span className="max-sm:sr-only">Restart</span>
            </button>
          )}
          {connected && (
            <button
              onClick={stopSession}
              className="flex items-center gap-1.5 px-2.5 py-2 bg-port-error/20 hover:bg-port-error/30 text-port-error rounded-lg text-sm transition-colors min-h-[44px] min-w-[44px] shrink-0"
              title={isLiveRun ? 'Stop this TUI run' : 'Kill current session'}
            >
              <PowerOff size={16} />
              <span className="max-sm:sr-only">Stop</span>
            </button>
          )}
          <button
            onClick={startNewSession}
            className="flex items-center gap-1.5 px-2.5 py-2 bg-port-accent hover:bg-port-accent/80 text-white rounded-lg text-sm transition-colors min-h-[44px] min-w-[44px] shrink-0"
            title="Start new session"
          >
            <Power size={16} />
            <span className="max-sm:sr-only">New</span>
          </button>
        </div>
      </div>
      )}

      {/* Session tabs */}
      <ExecutionOptionsAttribution value={sessions.find(session => session.sessionId === activeSessionId)?.executionOptions} />
      {!isFullscreen && sessions.length > 0 && (
        <ShellSessionTabs
          sessions={sessions}
          activeSessionId={activeSessionId}
          onSwitch={switchToSession}
          onKill={killOtherSession}
          onNew={startNewSession}
        />
      )}

      {/* Quick commands toolbar — one horizontally-scrollable row rather than a
          wrapping grid, so it costs a fixed ~40px of vertical space no matter how
          many quick commands there are. The folder dropdown sits OUTSIDE the
          scroller: an absolutely-positioned menu is clipped by `overflow-x-auto`.
          The provider launcher portals its panel, so it rides inside. */}
      {!isFullscreen && connected && (
        <div className="flex items-center gap-2">
          <div className="flex items-center gap-2 flex-1 min-w-0 overflow-x-auto scrollbar-hide touch-pan-x">
            <TerminalHotKeys {...hotKeyProps} />
            <div className="w-px h-6 bg-port-border shrink-0" />
            <ShellProviderLauncher
              providers={providers.list}
              loading={providers.loading}
              onOpen={loadProviders}
              onLaunch={launchProvider}
            />
            {visibleQuickCommands(isFeatureEnabled).map(({ label, command }) => (
              <button
                key={label}
                onClick={() => sendCommand(command)}
                className="px-3 py-1.5 bg-port-card hover:bg-port-border text-gray-300 hover:text-white rounded text-xs font-mono transition-colors border border-port-border min-h-[40px] shrink-0"
                title={command}
              >
                {label}
              </button>
            ))}
          </div>

          {/* App folder cd selector */}
          <div className="relative shrink-0" ref={dropdownRef}>
            <button
              ref={folderTriggerRef}
              type="button"
              onClick={() => setFolderDropdownOpen(prev => !prev)}
              className="flex items-center gap-1.5 px-2.5 py-1.5 bg-port-card hover:bg-port-border text-gray-300 hover:text-white rounded text-xs transition-colors border border-port-border min-h-[40px]"
              title="cd to app folder"
              aria-label="cd to app folder"
              aria-expanded={folderDropdownOpen}
            >
              <FolderOpen size={14} aria-hidden="true" />
              <span className="hidden sm:inline">cd to app</span>
              <ChevronDown size={12} aria-hidden="true" className={`transition-transform ${folderDropdownOpen ? 'rotate-180' : ''}`} />
            </button>
            {folderDropdownOpen && (
              <div
                role="group"
                aria-label="App folders"
                className="absolute right-0 top-full mt-1 w-64 max-w-[calc(100vw-1rem)] max-h-80 overflow-y-auto bg-port-card border border-port-border rounded-lg shadow-xl z-50"
              >
                {appFolders.map(({ name, path }) => (
                  <button
                    key={name}
                    type="button"
                    onClick={() => {
                      sendCd(path);
                      setFolderDropdownOpen(false);
                    }}
                    className="w-full text-left px-3 py-2 pointer-coarse:min-h-11 text-xs font-mono text-gray-300 hover:bg-port-border hover:text-white transition-colors"
                  >
                    {name}
                  </button>
                ))}
                {appFoldersState === 'ready' && appFolders.length === 0 && (
                  <div className="px-3 py-2 text-xs text-gray-500">No folders found</div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {hostControlForbidden && (
        <div role="alert" className="shrink-0 px-3 py-2 rounded-lg border border-port-warning/40 bg-port-warning/10 text-sm text-port-warning">
          The shell only runs for a local connection while no instance password is set. Set an instance password in Settings to use the shell remotely.
        </div>
      )}

      {/* Terminal container — drops the rounded border in fullscreen so it sits flush */}
      <div className={`flex-1 bg-port-bg overflow-hidden ${isFullscreen ? '' : 'rounded-lg border border-port-border'}`}>
        <div
          ref={terminalRef}
          data-scroll-restore="off"
          className="w-full h-full"
          style={{ padding: '8px' }}
        />
      </div>

      {/* The keyboard exit has to be visible text, not a title tooltip: the
          terminal claims Tab for completion, so Shift+Tab (handled in
          useShellSession's custom key handler) is the documented way back out —
          WCAG 2.1.2 wants the escape discoverable, not just wired. */}
      <p className="shrink-0 px-1 text-xs text-gray-500">
        <Kbd size="sm">Shift+Tab</Kbd> moves focus out of the terminal
      </p>

      {/* Fullscreen control bar — compact, single-row, horizontally scrollable so
          the TUI-driving keys stay reachable by thumb without the stacked toolbars. */}
      {isFullscreen && (
        <div className="flex items-center gap-1.5 mt-2 overflow-x-auto scrollbar-hide touch-pan-x pb-1">
          <button
            onClick={() => setIsFullscreen(false)}
            className="flex items-center gap-1.5 px-3 py-1.5 bg-port-card hover:bg-port-border text-gray-300 hover:text-white rounded text-xs transition-colors border border-port-border min-h-[40px] shrink-0"
            title="Exit fullscreen"
            aria-label="Exit fullscreen"
          >
            <Minimize2 size={14} />
            <span className="hidden sm:inline">Exit</span>
          </button>
          <div className="w-px h-6 bg-port-border shrink-0" />
          {connected && (
            <>
              {/* Both popovers open upward — this bar is pinned to the bottom of
                  the viewport — and both portal out, so this scroller can't clip them. */}
              <TerminalHotKeys {...hotKeyProps} popoverPlacement="above" />
              <ShellProviderLauncher
                providers={providers.list}
                loading={providers.loading}
                onOpen={loadProviders}
                onLaunch={launchProvider}
                placement="above"
              />
            </>
          )}
        </div>
      )}
    </div>
  );
}
