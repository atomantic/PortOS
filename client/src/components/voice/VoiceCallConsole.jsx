import { useMemo, useRef, useState } from 'react';
import { useSearchParams } from '../../lib/router/index.js';
import { AVATAR_CHANNEL_COUNT } from '../../../../server/lib/voice/channels.js';
import { AudioLines, Brain, ChevronDown, ChevronUp, Radio, ScanFace, Timer, Trash2, Video } from '../icons';
import AvatarChannelsPanel from './AvatarChannelsPanel';
import AvatarRuntimeSettings from './AvatarRuntimeSettings';
import ChannelRendererSelector from './ChannelRendererSelector';
import RealtimeCallPanel from './RealtimeCallPanel';
import SatPhoneHandset from './SatPhoneHandset';
import VoiceTurnContent from './VoiceTurnContent';
import ChannelBrainPicker from './ChannelBrainPicker';
import { patchAvatarChannel } from '../../services/apiVoiceAvatar';
import { useAvatarRuntime } from './useAvatarRuntime';
import { activeChannelOf, channelLlm, formatChannelLlmLabel, useAvatarLibrary } from './useAvatarLibrary';
import { safeReadStorage, safeWriteStorage } from '../../lib/safeStorage';
import useStickToBottom from '../../hooks/useStickToBottom';
import useVoiceLlmResidency from '../../hooks/useVoiceLlmResidency';
import { voiceLlmResidencyBadge } from './voiceLlmResidencyBadge';
import { mergeTimingLines, useVoiceTimingLog } from './useVoiceTimingLog';
import { formatClockTime } from '../../lib/formatters';


const TAB_KEY = 'portos.voice.callTab';
const TABS = ['video', 'brain', 'avatars', 'realtime'];

/**
 * Station settings as compact disclosure chips instead of stacked cards,
 * so the handset and log stay above the fold on a phone. Each chip carries its
 * live status and opens one panel at a time; tapping the open chip folds it.
 */
function StationTabs({ tab, onSelectTab, tuneRequest, appearanceRequest, onOpenAppearance, runningAvatar, llmProvider, llmModel, llmResidency, onLlmSaved, agentDefaults, avatarData, avatarError, onUpdateAvatarData, onRefetchAvatar }) {
  const [realtimeMounted, setRealtimeMounted] = useState(() => tab === 'realtime');
  const { data: library, updateData: updateLibrary } = useAvatarLibrary();
  const choose = (next) => {
    const value = tab === next ? null : next;
    if (value === 'realtime') setRealtimeMounted(true);
    onSelectTab(value);
  };
  const channel = activeChannelOf(library);
  const handleVideoRenderer = (next) => {
    if (!channel) return;
    if (next === 'rigged' && (!channel.rig || channel.rig.unavailable)) {
      onOpenAppearance(channel.index, { needsRigPrompt: true });
      return;
    }
    patchAvatarChannel(channel.index, { renderer: next })
      .then((updated) => updateLibrary?.(updated))
      .catch(() => {});
  };
  const videoStatus = channel?.renderer === 'rigged' ? channel.rig?.unavailable ? '3D unavailable' : 'Rigged 3D' : channel?.renderer === 'still' ? 'Still portrait' : runningAvatar ? 'Live' : 'Still portrait';
  const avatarsStatus = channel ? `CH${channel.index + 1} on air` : 'Channels';
  const brain = channelLlm(channel, llmProvider, llmModel);
  const brainModel = formatChannelLlmLabel(brain.provider, brain.model);
  const residencyBadge = voiceLlmResidencyBadge(llmResidency);
  const brainStatus = residencyBadge ? `${brainModel} · ${residencyBadge.short}` : brainModel;
  const tabs = [
    { id: 'video', label: 'Video feed', status: videoStatus, Icon: Video, led: runningAvatar ? 'bg-port-accent shadow-[0_0_6px_rgb(var(--port-accent))]' : 'bg-port-success' },
    { id: 'brain', label: 'Voice brain', status: brainStatus, Icon: Brain, led: residencyBadge?.led },
    { id: 'avatars', label: 'Channels', status: avatarsStatus, Icon: ScanFace },
    { id: 'realtime', label: 'Realtime voice', status: 'Speech to speech', Icon: AudioLines },
  ];

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div role="group" aria-label="Station settings" className="grid grid-cols-[repeat(auto-fit,minmax(8.5rem,1fr))] gap-2">
        {tabs.map(({ id, label, status, Icon, led }) => (
          <button
            key={id}
            type="button"
            aria-expanded={tab === id}
            aria-controls={tab === id ? `station-panel-${id}` : undefined}
            onClick={() => choose(id)}
            className={`flex min-h-11 min-w-0 items-center gap-2 rounded-xl border px-2.5 py-1.5 text-left transition-colors ${
              tab === id ? 'border-port-accent bg-port-accent/10' : 'border-port-border bg-port-card hover:border-port-accent'
            }`}
          >
            <Icon size={14} aria-hidden="true" className="shrink-0 text-port-accent" />
            <span className="min-w-0 flex-1">
              <span className="block font-mono text-[10px] uppercase tracking-[0.14em] text-port-text-muted">{label}</span>
              <span className="flex items-center gap-1.5 font-mono text-xs font-semibold text-port-text">
                {led && <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${led}`} />}
                <span className="truncate" title={status}>{status}</span>
              </span>
            </span>
            {tab === id ? <ChevronUp size={14} aria-hidden="true" className="shrink-0 text-port-text-muted" /> : <ChevronDown size={14} aria-hidden="true" className="shrink-0 text-port-text-muted" />}
          </button>
        ))}
      </div>

      {tab === 'video' && (
        <div id="station-panel-video" className="space-y-3">
          {channel && (
            <div className="space-y-2.5 rounded-xl border border-port-border bg-port-card p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-port-text-muted">
                  {`CH${channel.index + 1}${channel.label ? ` · ${channel.label}` : ''} renderer`}
                </span>
                {channel.renderer === 'rigged' && channel.rig && (
                  <span className={`text-xs ${channel.rig.unavailable ? 'text-port-warning' : 'text-port-accent-text'}`}>
                    {channel.rig.unavailable ? '3D unavailable' : channel.rig.humanoidName || '3D avatar'}
                  </span>
                )}
              </div>
              <ChannelRendererSelector
                value={channel.renderer || 'auto'}
                ariaLabel={`Channel ${channel.index + 1} avatar renderer`}
                onChange={handleVideoRenderer}
              />
              {channel.renderer === 'rigged' && (
                <p className="text-xs text-port-text-muted">
                  The browser drives the face from assistant audio. A still portrait is used when the rig cannot load.
                </p>
              )}
              {channel.renderer === 'still' && (
                <p className="text-xs text-port-text-muted">
                  The on-air channel uses its fallback portrait without animation.
                </p>
              )}
              {channel.renderer && channel.renderer !== 'auto' && (
                <details>
                  <summary className="cursor-pointer text-xs text-port-text-muted">AvatarForcing runtime (optional)</summary>
                  <div className="mt-2">
                    <AvatarRuntimeSettings data={avatarData} error={avatarError} updateData={onUpdateAvatarData} refetch={onRefetchAvatar} compact />
                  </div>
                </details>
              )}
            </div>
          )}
          {(!channel?.renderer || channel.renderer === 'auto') && (
            <AvatarRuntimeSettings data={avatarData} error={avatarError} updateData={onUpdateAvatarData} refetch={onRefetchAvatar} compact />
          )}
        </div>
      )}
      {tab === 'brain' && (
        <div id="station-panel-brain">
          <ChannelBrainPicker compact globalProvider={llmProvider} globalModel={llmModel} residency={llmResidency} onGlobalSaved={onLlmSaved} />
        </div>
      )}
      {tab === 'avatars' && (
        <div id="station-panel-avatars">
          <AvatarChannelsPanel
            agentDefaults={{ ...agentDefaults, provider: llmProvider, model: llmModel }}
            tuneRequest={tuneRequest}
            appearanceRequest={appearanceRequest}
          />
        </div>
      )}
      {realtimeMounted && (
        <div id="station-panel-realtime" hidden={tab !== 'realtime'}>
          <RealtimeCallPanel compact />
        </div>
      )}
    </div>
  );
}

export default function VoiceCallConsole({
  stage, history, interimTranscript, capturing, handsFree, canChangeMicMode,
  hotkey, draft, onDraft, onSend, onMic, onMode, onInterrupt, onEnd, onClear, avatarIdlePaused,
  agentName, voiceLabel, llmProvider, llmModel, onLlmSaved, agentDefaults, volume = 0.85, muted = false, onVolumeChange, onToggleMute,
  ttsRate = 1, onTtsRateChange, ttsRateDisabledReason, signalLevel = 0, signalSpectrum = null, visionEnabled = false, onToggleVision, images,
  layout = 'page',
}) {
  // `dock` stacks the handset over the log for a page that shows the call
  // beside other work; station settings stay on the Voice Call page.
  const dock = layout === 'dock';
  const [params] = useSearchParams();
  const tune = Number(params.get('tune'));
  const openChannel = !dock && Number.isInteger(tune) && tune >= 1 && tune <= AVATAR_CHANNEL_COUNT;
  const [stationTab, setStationTab] = useState(() => {
    if (openChannel) return 'avatars';
    const saved = safeReadStorage(TAB_KEY);
    return saved === 'none' ? null : TABS.includes(saved) ? saved : 'video';
  });
  const [tuneRequest, setTuneRequest] = useState(() => openChannel ? { index: tune - 1, seq: 1 } : null);
  const [appearanceRequest, setAppearanceRequest] = useState(null);
  const { data: library } = useAvatarLibrary();
  const onAirChannel = activeChannelOf(library);
  const { data, error, updateData, refetch } = useAvatarRuntime(true, { autoStart: Boolean(library && (!onAirChannel?.renderer || onAirChannel.renderer === 'auto')) });
  const selectStationTab = (next) => {
    safeWriteStorage(TAB_KEY, next || 'none');
    setStationTab(next);
    if (next === 'video') refetch();
  };
  const openBrainTab = () => selectStationTab(stationTab === 'brain' ? null : 'brain');
  const tuneChannel = (index) => {
    selectStationTab('avatars');
    setTuneRequest((prev) => ({ index, seq: (prev?.seq ?? 0) + 1 }));
  };
  const openChannelAppearance = (index, { needsRigPrompt = false } = {}) => {
    selectStationTab('avatars');
    setAppearanceRequest((prev) => ({ index, needsRigPrompt, seq: (prev?.seq ?? 0) + 1 }));
  };
  const runningAvatar = Boolean(!error && data?.supported && data.phase === 'running');
  // The on-air channel may run its own LLM; the server reads the same channel.
  const onAirLlm = channelLlm(onAirChannel, llmProvider, llmModel);
  const llmResidency = useVoiceLlmResidency({ provider: onAirLlm.provider, model: onAirLlm.model, stage, autoPreload: true });
  const timing = useVoiceTimingLog();
  const rows = mergeTimingLines(history, timing.enabled ? timing.lines : []);
  const hasRows = rows.length > 0;
  const scrollRef = useRef(null);
  const follow = useStickToBottom(scrollRef, {
    enabled: layout,
    revision: useMemo(() => [history, interimTranscript, timing.lines], [history, interimTranscript, timing.lines]),
  });
  const clearLog = () => {
    timing.clear();
    if (history.length) onClear?.();
  };

  const handset = (
    <SatPhoneHandset
      variant="page"
      stage={stage}
      capturing={capturing}
      handsFree={handsFree}
      canChangeMicMode={canChangeMicMode}
      hotkey={hotkey}
      draft={draft}
      onDraft={onDraft}
      onSend={() => { follow(); onSend(); }}
      onMic={onMic}
      onMode={onMode}
      onInterrupt={onInterrupt}
      onEnd={onEnd}
      avatarIdlePaused={avatarIdlePaused}
      agentName={agentName}
      voiceLabel={voiceLabel}
      llmProvider={llmProvider}
      llmModel={llmModel}
      llmResidency={llmResidency}
      onLlmSaved={onLlmSaved}
      avatarData={data}
      runningAvatar={runningAvatar}
      volume={volume}
      muted={muted}
      onVolumeChange={onVolumeChange}
      onToggleMute={onToggleMute}
      ttsRate={ttsRate}
      onTtsRateChange={onTtsRateChange}
      ttsRateDisabledReason={ttsRateDisabledReason}
      signalLevel={signalLevel}
      signalSpectrum={signalSpectrum}
      visionEnabled={visionEnabled}
      onToggleVision={onToggleVision}
      onOpenBrain={dock ? undefined : openBrainTab}
      brainExpanded={!dock && stationTab === 'brain'}
      brainControlsId="station-panel-brain"
      onTuneChannel={dock ? undefined : tuneChannel}
      images={images}
    />
  );
  // Transmission log (the composer lives on the handset).
  const log = (
    <section className={`flex min-w-0 flex-col gap-3 rounded-2xl border border-port-border bg-port-card p-3.5 text-port-text sm:p-4 ${dock ? 'min-h-0 flex-1' : ''}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Radio size={15} aria-hidden="true" className="shrink-0 text-port-accent" />
          <h2 className="font-mono text-xs font-semibold uppercase tracking-[0.14em] text-port-text">
            Transmission log
          </h2>
          {history.length > 0 && (
            <span className="rounded border border-port-border bg-port-bg px-1.5 py-0.5 font-mono text-[10px] text-port-text-muted">
              {history.length}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={timing.toggle}
            aria-pressed={timing.enabled}
            title={timing.enabled ? 'Hide stage timings' : 'Show stage timings'}
            aria-label="Stage timings"
            className={`satphone-key inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border px-2.5 ${
              timing.enabled ? 'border-port-accent text-port-accent' : 'text-port-text-muted hover:text-port-text'
            }`}
          >
            <Timer size={14} aria-hidden="true" />
          </button>
          {hasRows && onClear && (
            <button
              type="button"
              onClick={clearLog}
              title="Clear transmission log"
              aria-label="Clear transmission log"
              className="satphone-key inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border px-2.5 text-port-text-muted hover:text-port-error-text"
            >
              <Trash2 size={14} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      <div
        ref={scrollRef}
        data-scroll-restore="off"
        className={`satphone-log-well overflow-y-auto rounded-xl border p-3.5 ${dock ? 'min-h-32 flex-1' : 'min-h-48 max-h-96'}`}
      >
        <div
          role="log"
          aria-live="polite"
          aria-label="Transmission log"
          className="space-y-2.5 break-words font-mono text-xs leading-relaxed sm:text-sm"
        >
          {!hasRows && !interimTranscript && (
            <p className="text-port-text-muted">
              Channel quiet. Press TALK or type on the handset.
            </p>
          )}
          {rows.map(({ turn, timing: line }, i) => (line ? (
            <p key={i} className="text-[10px] leading-snug text-port-text-muted sm:text-[11px]">
              <span className="tabular-nums">{formatClockTime(line.at, { milliseconds: true })}</span>
              {' '}
              <span className="tabular-nums text-port-accent">{line.ms === null ? '' : `+${line.ms}ms`}</span>
              {' '}
              <span className="uppercase">{line.source === 'server' ? 'srv' : 'app'}</span>
              {' '}
              {line.label}
            </p>
          ) : (
            <div key={i}>
              <span
                className={`mr-2 inline-block rounded px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider ${
                  turn.role === 'user'
                    ? 'bg-port-accent-2/15 text-port-accent-2-text'
                    : 'bg-port-accent/15 text-port-accent-text'
                }`}
              >
                {turn.role === 'user' ? 'You' : 'Agent'}
              </span>
              <VoiceTurnContent turn={turn} />
            </div>
          )))}
        </div>
        {interimTranscript && (
          <p aria-hidden="true" className="mt-2 font-mono text-xs italic">
            <span className="mr-2 rounded bg-port-accent-2/15 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-port-accent-2-text">
              You…
            </span>
            {interimTranscript}
          </p>
        )}
      </div>

    </section>
  );

  if (dock) {
    return (
      // Fills a height-bounded host, the log taking what the handset leaves;
      // a host without a bounded height caps the log well itself.
      <section data-voice-widget aria-label="PortOS call console" className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
        {handset}
        {log}
      </section>
    );
  }

  return (
    <section
      data-voice-widget
      aria-label="PortOS call console"
      className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(20rem,23.5rem)_minmax(0,1fr)] lg:items-start"
    >
      {/* Left column: Hero Video-Enabled Satellite Phone Handset */}
      <div className="mx-auto w-full max-w-[23.5rem] lg:mx-0">
        {handset}
      </div>

      {/* Right column: station settings tabs + transmission log */}
      <div className="flex min-w-0 flex-col gap-4">
        <StationTabs
          tab={stationTab}
          onSelectTab={selectStationTab}
          tuneRequest={tuneRequest}
          appearanceRequest={appearanceRequest}
          onOpenAppearance={openChannelAppearance}
          runningAvatar={runningAvatar}
          llmProvider={llmProvider}
          llmModel={llmModel}
          llmResidency={llmResidency}
          onLlmSaved={onLlmSaved}
          agentDefaults={{ ...agentDefaults, voiceLabel }}
          avatarData={data}
          avatarError={error}
          onUpdateAvatarData={updateData}
          onRefetchAvatar={refetch}
        />

        {log}
      </div>
    </section>
  );
}
