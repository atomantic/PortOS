import ListLoadError from '../../ui/ListLoadError';
import { AlertTriangle, BellRing, Brain, CirclePause, CirclePlay, PhoneCall, PhoneOff, Play, RefreshCw, Settings2, ShieldCheck, Square } from '../../icons';
import Banner from '../../ui/Banner';
import { timeUntil } from '../../../lib/formatters.js';
import { describeMindTurnProgress, mindTurnHeadline, mindTurnRuntimeSnapshot } from '../../../lib/mindTurnProgress.js';
import { useLiveTurnProgress } from './MindPanelParts.jsx';

const STATUS_HEADLINES = {
  waiting: 'Waiting for the next wake',
  paused: 'Mind paused',
  idle: 'Mind idle',
  disabled: 'Mind disabled',
};

function PersistentMindThoughtStatus({ state, model, progress, sampleReceivedAt = null }) {
  // A caller with no /mind/runtime snapshot (the CoS Config tab) still gets the
  // state-only reading: the quota/retry phase resolves from the public state
  // alone, while elapsed and heartbeat freshness stay absent rather than guessed.
  const baseTurn = progress || describeMindTurnProgress({ state });
  const turn = useLiveTurnProgress(baseTurn, sampleReceivedAt);
  const scheduled = state?.started && state?.nextWakeAt && ['idle', 'waiting'].includes(state.status);
  const headline = mindTurnHeadline(turn, timeUntil)
    || (turn.phase === 'thinking' ? `Thinking${model ? ` with ${model}` : ''}`
      : scheduled ? `Waiting · next wake ${timeUntil(state.nextWakeAt)}`
        : STATUS_HEADLINES[state?.status] || 'Mind status unknown');
  // The stage answers "is it actually processing?", the durations answer "for
  // how long?" — a bare headline could not distinguish either from a hang.
  const label = [headline, turn.stage, turn.detail].filter(Boolean).join(' · ');
  const attention = turn.phase === 'stalled' || turn.phase === 'blocked';

  return (
    <span
      data-testid="mind-thought-status"
      data-phase={turn.phase}
      role="status"
      aria-busy={turn.busy}
      className={`inline-flex min-w-0 max-w-full items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-medium ${attention ? 'border-port-warning/60 bg-port-warning/10 text-port-warning' : turn.busy ? 'border-port-accent/60 bg-port-accent/10 text-port-accent' : 'border-port-border text-port-text-muted'}`}
    >
      {attention
        ? <AlertTriangle size={14} className="shrink-0" aria-hidden="true" />
        : <Brain size={14} className={turn.busy ? 'shrink-0 animate-pulse motion-reduce:animate-none' : 'shrink-0'} aria-hidden="true" />}
      <span className="truncate" title={label}>{label}</span>
      {turn.phase === 'thinking' && (
        <span className="inline-flex shrink-0 gap-0.5" aria-hidden="true">
          {[0, 1, 2].map((index) => (
            <span
              key={index}
              className="h-1 w-1 animate-bounce rounded-full bg-current motion-reduce:animate-none"
              style={{ animationDelay: `${index * 120}ms` }}
            />
          ))}
        </span>
      )}
    </span>
  );
}
function MindIconAction({ label, icon: Icon, pending = false, disabled = false, describedBy, onClick }) {
  const title = pending ? `${label}…` : label;
  return (
    <span title={title} className="inline-flex shrink-0">
      <button
        type="button"
        aria-label={label}
        aria-describedby={describedBy}
        aria-busy={pending || undefined}
        disabled={disabled || pending}
        onClick={onClick}
        className="flex size-9 items-center justify-center rounded-lg border border-port-border text-port-text hover:border-port-accent hover:bg-port-accent/10 focus-visible:outline-2 focus-visible:outline-port-accent disabled:cursor-not-allowed disabled:opacity-50 pointer-coarse:size-11"
      >
        {pending ? <RefreshCw size={16} className="animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <Icon size={16} aria-hidden="true" />}
      </button>
    </span>
  );
}

export default function MindHeader({
  state,
  isPaused,
  mind,
  turnProgress,
  sampleReceivedAt = null,
  runtime,
  profileReady,
  lifecyclePending,
  loading,
  setupSaving,
  setupDirty,
  runLifecycle,
  openPanel,
  runtimeLoading,
  visibilityLoading,
  loadHistory,
  loadRuntime,
  loadVisibility,
  loadError,
}) {
  const showProfile = mind || !loadError;
  const profile = mind?.profile;
  const model = profile?.effectiveModel;
  const modelLabel = model ? `${model}${profile.model ? '' : ' (provider default)'}` : 'No model';
  const profileLabel = mind ? `${modelLabel} · ${profile?.providerId || 'No provider'} · machine-local` : 'Loading profile…';
  const readinessDescription = !profileReady && profile?.readyError ? 'mind-profile-readiness' : undefined;
  const configure = !state?.started && !profileReady;
  return (
    <header className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-port-border bg-port-card/70 px-3 py-2 cos-wide:col-start-2 cos-wide:row-start-1">
      <div className="flex min-w-0 flex-auto items-center gap-2">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-port-accent/15 text-port-accent ring-1 ring-port-accent/30">
          <Brain size={17} aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <h2 id="mind-heading" aria-live="polite" className="truncate text-base font-semibold text-port-accent" title={mind?.identity?.name}>
            {mind ? mind.identity?.name || 'Name not yet chosen' : loadError ? 'Identity unavailable' : 'Loading identity…'}
          </h2>
          {showProfile && (
            <p className="truncate text-xs text-port-text-muted" title={profileLabel}>{profileLabel}</p>
          )}
        </div>
      </div>
      <PersistentMindThoughtStatus
        state={state}
        progress={turnProgress}
        sampleReceivedAt={sampleReceivedAt}
        model={mindTurnRuntimeSnapshot(state, runtime)?.model || model}
      />
      <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1" role="group" aria-label="Persistent mind lifecycle">
        {!state?.started && mind && <MindIconAction label="Start" icon={CirclePlay} pending={lifecyclePending === 'start'} disabled={loading || setupSaving || setupDirty || !profileReady} describedBy={readinessDescription} onClick={() => runLifecycle('start')} />}
        <MindIconAction label="Wake now" icon={BellRing} pending={lifecyclePending === 'wake'} disabled={loading || setupSaving || setupDirty || !profileReady || Boolean(lifecyclePending) || Boolean(state?.activeTurnId)} describedBy={readinessDescription} onClick={() => runLifecycle('wake')} />
        {state?.started && !isPaused && <MindIconAction label="Pause" icon={CirclePause} pending={lifecyclePending === 'pause'} disabled={Boolean(lifecyclePending)} onClick={() => runLifecycle('pause')} />}
        {state?.started && isPaused && <MindIconAction label="Resume" icon={Play} pending={lifecyclePending === 'resume'} disabled={Boolean(lifecyclePending)} onClick={() => runLifecycle('resume')} />}
        {state?.started && <MindIconAction label="Stop" icon={Square} pending={lifecyclePending === 'stop'} disabled={Boolean(lifecyclePending)} onClick={() => runLifecycle('stop')} />}
        <MindIconAction label={configure ? 'Configure' : 'Settings'} icon={Settings2} onClick={() => openPanel('settings')} />
        <MindIconAction label="Tools & permissions" icon={ShieldCheck} onClick={() => openPanel('tools')} />
        <MindIconAction label="Reload" icon={RefreshCw} pending={loading || runtimeLoading || visibilityLoading} onClick={() => {
          void loadHistory({ reset: true });
          void loadRuntime();
          void loadVisibility({ refresh: true });
        }} />
      </div>
      {readinessDescription && <p id={readinessDescription} className="basis-full text-xs text-port-text-muted">{profile.readyError}</p>}
      {mind && !mind.identity?.name && <p className="basis-full text-xs text-port-text-muted">Mind can choose its name on the next enabled wake. Free to change later.</p>}
    </header>
  );
}

export function MindNotices({ callState, hangUpCall, hangingUp, gap, loadError, showLoadError, loading, loadHistory, lifecycleError }) {
  return (
    <>
      {callState?.active && (
        <Banner
          tone="info"
          icon={PhoneCall}
          title="On a FaceTime Audio call"
          actions={
            <button
              type="button"
              onClick={hangUpCall}
              disabled={hangingUp}
              className="flex min-h-[36px] items-center gap-1.5 rounded border border-port-border px-3 text-xs text-port-text hover:bg-port-border/50 disabled:opacity-50"
            >
              <PhoneOff size={14} aria-hidden="true" />{hangingUp ? 'Hanging up…' : 'Hang up'}
            </button>
          }
        >
          {callState.turns > 0 ? `${callState.turns} turn${callState.turns === 1 ? '' : 's'} so far.` : 'Just connected.'}
        </Banner>
      )}

      {gap && <Banner tone="warning" title="History gap detected">The saved cursor is no longer retained. The visible trace was reloaded from the newest bounded snapshot.</Banner>}
      {showLoadError && loadError && <ListLoadError what="the persistent mind conversation" error={{ message: loadError }} onRetry={() => loadHistory({ reset: true })} retrying={loading} />}
      {lifecycleError && <Banner tone="error" title="Action failed">{lifecycleError}</Banner>}
    </>
  );
}
