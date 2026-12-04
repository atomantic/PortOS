import { useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import { PhoneOff, Radio, Settings2 } from '../../icons';
import { useVoiceConsole, useVoiceEnabled } from '../../voice/VoiceWidgetGate';
import DashboardPanel from './DashboardPanel';

function DockedConsole() {
  const hostRef = useVoiceConsole('dock');
  return <div ref={hostRef} className="min-w-0" />;
}

/**
 * The live call with CoS, docked beside the work it talks about. Opening the
 * dashboard never starts the call: hosting the console loads the voice model
 * and the avatar runtime, so that waits for Start call. Leaving the dashboard
 * or hanging up returns the call to the floating handset's standby.
 */
export default function CallPanel() {
  const enabled = useVoiceEnabled();
  const [onCall, setOnCall] = useState(false);
  const live = enabled && onCall;

  return (
    <DashboardPanel
      id="call"
      code="T1"
      title="Call"
      icon={Radio}
      meta={live ? 'live' : enabled ? 'standby' : 'off'}
      state={live ? 'active' : 'idle'}
      to="/voice/call"
      toLabel="Station"
      actions={live && (
        <button
          type="button"
          onClick={() => setOnCall(false)}
          className="inline-flex min-h-9 items-center gap-1 rounded-md border border-port-error/40 px-2 text-xs text-port-error transition-colors hover:bg-port-error/10 pointer-coarse:min-h-11"
        >
          <PhoneOff size={13} aria-hidden="true" />
          Hang up
        </button>
      )}
      bodyClassName="p-2"
    >
      {live ? <DockedConsole /> : (
        <div className="flex flex-col items-start gap-3 p-2">
          {enabled ? (
            <>
              <p className="text-sm text-port-text">
                Talk to your Chief of Staff about the queue, agents and apps on this screen.
              </p>
              <p className="text-xs text-port-text-muted">
                Starting the call loads the voice model and the avatar video on this machine.
              </p>
              <button
                type="button"
                onClick={() => setOnCall(true)}
                className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-port-accent bg-port-accent/10 px-4 text-sm font-medium text-port-accent transition-colors hover:bg-port-accent/20"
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
                className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-port-border px-4 text-sm text-port-text transition-colors hover:border-port-accent hover:text-port-accent"
              >
                <Settings2 size={16} aria-hidden="true" />
                Set up voice
              </Link>
            </>
          )}
        </div>
      )}
    </DashboardPanel>
  );
}
