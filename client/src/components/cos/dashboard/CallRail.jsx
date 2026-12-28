import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import '../../voice/satphone.css';
import { Link } from '../../../lib/router/index.js';
import { ChevronDown, ChevronRight, ChevronUp, PanelLeftClose, PhoneOff, Radio, Settings2 } from '../../icons';
import Pill from '../../ui/Pill';
import AvatarPortrait from '../../voice/AvatarPortrait';
import { activeChannelOf, useAvatarLibrary } from '../../voice/useAvatarLibrary';
import { useVoiceCallLive, useVoiceConsole, useVoiceEnabled } from '../../voice/VoiceWidgetGate';
import { END_CALL_EVENT } from '../../../services/voiceVisibility';

function DockedConsole() {
  const hostRef = useVoiceConsole('dock');
  return <div ref={hostRef} className="flex min-h-0 min-w-0 flex-1 flex-col" />;
}

const CHIP = 'rounded border border-port-border bg-port-bg/85 px-2 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-port-text';

/** The active channel's still portrait: what the call will show, without starting the avatar runtime. */
function StandbyPortrait({ channel, dimmed }) {
  return (
    <div className="relative aspect-[4/5] w-20 shrink-0 overflow-hidden rounded-xl border border-port-border bg-port-bg cos-wide:w-full [@media(max-height:500px)]:hidden">
      <AvatarPortrait
        filename={channel?.avatar}
        cover
        alt={channel?.label ? `Channel ${channel.index + 1}, ${channel.label}` : 'Chief of Staff'}
        className={`size-full object-cover object-[50%_22%] ${dimmed ? 'opacity-50 grayscale' : ''}`}
      />
      {channel && (
        <span className={`absolute left-2.5 top-2.5 hidden cos-wide:inline ${CHIP}`}>
          CH{channel.index + 1}{channel.label ? ` · ${channel.label}` : ''}
        </span>
      )}
      <span className={`absolute right-2.5 top-2.5 hidden cos-wide:inline ${CHIP}`}>{dimmed ? 'Off' : 'Standby'}</span>
    </div>
  );
}

/**
 * The dashboard's call with CoS, in the rail the avatar panel holds on the
 * other tabs. Stacked above the cards (below `cos-wide`) it is height-bounded
 * with standby collapsed by default and the portrait omitted on short viewports.
 * Standby shows the active channel's portrait; Start call hosts
 * the voice console here, which loads the voice model and the avatar runtime,
 * so opening the dashboard never does. A call started elsewhere on the page
 * docks here too. Hang up (here or on the handset) ends the call; leaving the
 * dashboard keeps it live in the floating handset, and coming back docks it here.
 */
export default function CallRail({ desktopCollapsed = false, onToggleDesktop, desktopToggleRef } = {}) {
  const enabled = useVoiceEnabled();
  // A call that carried on while the user was on another page docks again here.
  const callLive = useVoiceCallLive();
  const [onCall, setOnCall] = useState(callLive);
  const [wasLive, setWasLive] = useState(callLive);
  const [mobileCollapsed, setMobileCollapsed] = useState(true);
  const [railVisible, setRailVisible] = useState(false);
  const railRef = useRef(null);
  // Dock on the rising edge only: `callLive` also falls between push-to-talk
  // turns, and undocking then would take the console away mid-conversation.
  if (wasLive !== callLive) {
    setWasLive(callLive);
    if (callLive) setOnCall(true);
  }
  useEffect(() => {
    const onEndCall = () => setOnCall(false);
    window.addEventListener(END_CALL_EVENT, onEndCall);
    return () => window.removeEventListener(END_CALL_EVENT, onEndCall);
  }, []);
  const hangUp = () => window.dispatchEvent(new Event(END_CALL_EVENT));
  const docked = enabled && onCall;
  // Follow the container query even when the saved desktop preference is
  // collapsed. A hidden desktop host must release the handset to float.
  useLayoutEffect(() => {
    if (!desktopCollapsed || !docked) return;
    const rail = railRef.current;
    const update = () => setRailVisible(rail.offsetWidth > 0);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(rail);
    return () => observer.disconnect();
  }, [desktopCollapsed, docked]);
  const hostDocked = docked && (!desktopCollapsed || railVisible);
  const live = enabled && callLive;
  const showMobileToggle = !docked && !live;
  const mobileExpanded = !showMobileToggle || !mobileCollapsed;
  const { data: library } = useAvatarLibrary(enabled && !docked);
  const channel = activeChannelOf(library);

  return (
    <div className={desktopCollapsed ? 'min-w-0 cos-wide:overflow-hidden' : 'min-w-0 cos-wide:h-full'}>
      <aside
        ref={railRef}
        aria-labelledby="cos-call-rail-title"
        className={`flex min-h-0 min-w-0 flex-col gap-3 border-b border-port-border bg-linear-to-b from-port-card/80 to-port-card/40 p-3 cos-wide:h-full cos-wide:border-b-0 cos-wide:border-r cos-wide:px-4 cos-wide:py-4 ${
          desktopCollapsed ? 'cos-wide:hidden' : ''
        } ${
          docked ? 'max-h-[60vh] overflow-y-auto cos-wide:max-h-none [&_.satphone-log-well]:max-h-72 cos-wide:[&_.satphone-log-well]:max-h-none' : 'max-h-[40vh] overflow-y-auto cos-wide:max-h-none'
        }`}
      >
        <header className="flex min-h-11 shrink-0 items-center gap-2">
          <Radio size={16} aria-hidden="true" className="shrink-0 text-port-accent" />
          <h2 id="cos-call-rail-title" className="text-sm font-semibold text-port-text">Call</h2>
          <Pill tone={live ? 'success' : enabled ? 'accent' : 'muted'} size="xs" className="shrink-0">
            {live ? 'Live' : enabled ? 'Standby' : 'Voice off'}
          </Pill>
          <div className="ml-auto flex shrink-0 items-center gap-1">
            {docked && (
              <button
                type="button"
                onClick={hangUp}
                className="inline-flex min-h-9 items-center gap-1 rounded-md border border-port-error/40 px-2 text-xs text-port-error transition-colors hover:bg-port-error/10 pointer-coarse:min-h-11"
              >
                <PhoneOff size={13} aria-hidden="true" />
                Hang up
              </button>
            )}
            <Link
              to="/voice/call"
              className="inline-flex min-h-9 items-center gap-0.5 rounded-md px-2 text-xs text-port-text-muted transition-colors hover:bg-port-accent/10 hover:text-port-accent pointer-coarse:min-h-11"
            >
              Station
              <ChevronRight size={12} aria-hidden="true" />
            </Link>
            {onToggleDesktop && !desktopCollapsed && (
              <button
                ref={desktopToggleRef}
                type="button"
                onClick={onToggleDesktop}
                aria-label="Collapse Call rail"
                title="Collapse Call rail"
                className="hidden cos-wide:inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md text-port-text-muted transition-colors hover:bg-port-accent/10 hover:text-port-text"
              >
                <PanelLeftClose size={15} aria-hidden="true" />
              </button>
            )}
            {showMobileToggle && (
              <button
                type="button"
                onClick={() => setMobileCollapsed((collapsed) => !collapsed)}
                aria-expanded={mobileExpanded}
                aria-controls="cos-call-rail-body"
                aria-label={mobileExpanded ? 'Collapse Call details' : 'Expand Call details'}
                className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md text-port-text-muted transition-colors hover:bg-port-accent/10 hover:text-port-text cos-wide:hidden"
              >
                {mobileExpanded ? <ChevronUp size={16} aria-hidden="true" /> : <ChevronDown size={16} aria-hidden="true" />}
              </button>
            )}
          </div>
        </header>

        {hostDocked ? <DockedConsole /> : docked ? (
          <p className="text-xs text-port-text-muted">Call is active in the floating controls. Expand the rail to dock it here.</p>
        ) : (
          <div
            id="cos-call-rail-body"
            className={`${mobileExpanded ? 'flex' : 'hidden cos-wide:flex'} items-start gap-3 cos-wide:flex-col`}
          >
            <StandbyPortrait channel={channel} dimmed={!enabled} />
            <div className="flex min-w-0 flex-1 flex-col gap-2 cos-wide:w-full">
              {enabled ? (
                <>
                  <p className="text-sm text-port-text">Talk to your Chief of Staff about the queue and agents on this screen.</p>
                  <p className="text-xs text-port-text-muted [@media(max-height:500px)]:hidden">Starting the call loads the voice model and the avatar video on this machine.</p>
                  <button
                    type="button"
                    onClick={() => setOnCall(true)}
                    className="port-btn port-btn-tint min-h-11 gap-2 rounded-lg px-4 text-sm font-medium cos-wide:w-full"
                  >
                    <Radio size={16} aria-hidden="true" />
                    Start call
                  </button>
                </>
              ) : (
                <>
                  <p className="text-sm text-port-text">Voice is off on this instance.</p>
                  <Link
                    to="/voice/call"
                    className="inline-flex min-h-11 items-center justify-center gap-2 rounded-lg border border-port-border px-4 text-sm text-port-text transition-colors hover:border-port-accent hover:text-port-accent cos-wide:w-full"
                  >
                    <Settings2 size={16} aria-hidden="true" />
                    Set up voice
                  </Link>
                </>
              )}
            </div>
          </div>
        )}
      </aside>
    </div>
  );
}
