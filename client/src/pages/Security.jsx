import ProgressBar from '../components/ui/ProgressBar.jsx';
import { useState, useRef, useEffect, useCallback } from 'react';
import PageHeader from '../components/PageHeader';
import { Camera, Mic, MicOff, Video, VideoOff, RefreshCw, Settings, Volume2 } from '../components/icons';
import api from '../services/apiCore.js';
import Banner from '../components/ui/Banner';
import { FormField } from '../components/ui/FormField';
import { safeReadStorage, safeReadJsonStorage, safeWriteStorage, safeRemoveStorage } from '../lib/safeStorage';
import { resumeAudioContext } from '../lib/audioContext.js';
import useAudioSessionClaim from '../hooks/useAudioSessionClaim.js';

const MEDIA_CONSTRAINTS_KEY = 'portos-media-constraints';

export default function Security() {
  const videoRef = useRef(null);
  const audioRef = useRef(null);
  const audioContextRef = useRef(null);
  const mediaSourceRef = useRef(null);
  const analyserRef = useRef(null);
  const animationFrameRef = useRef(null);
  const deviceRestartTimerRef = useRef(null);
  const playbackGenerationRef = useRef(0);
  const streamingRef = useRef(false);

  // The monitor routes the host's microphone stream through its OWN
  // AudioContext to the speakers, so it can't inherit the shared lookahead
  // transport's `audioSession` option — it claims the iOS `playback` session by
  // hand for exactly as long as that graph is live. Everything this page sounds
  // is output-only (the capture happens on the server, not in the browser), and
  // without the claim the iPhone's ring/silent switch mutes a remote listen-in
  // that shows a moving level meter the whole time. See the audio-session note
  // in lib/audioContext.js.
  const { claim: claimAudioSession, release: releaseAudioSession } = useAudioSessionClaim('playback');

  const [streaming, setStreaming] = useState(false);
  const [streamRevision, setStreamRevision] = useState(0);
  const [videoEnabled, setVideoEnabled] = useState(true);
  const [audioEnabled, setAudioEnabled] = useState(true);
  const [devices, setDevices] = useState({ video: [], audio: [] });
  const [selectedVideo, setSelectedVideo] = useState('0');
  const [selectedAudio, setSelectedAudio] = useState('0');
  const [error, setError] = useState(null);
  const [deviceError, setDeviceError] = useState(null);
  const [audioLevel, setAudioLevel] = useState(0);
  const [showSettings, setShowSettings] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [audioNeedsInteraction, setAudioNeedsInteraction] = useState(false);

  // Load saved device preferences
  useEffect(() => {
    const saved = safeReadJsonStorage(MEDIA_CONSTRAINTS_KEY);
    if (saved && typeof saved === 'object') {
      const { videoDeviceId, audioDeviceId } = saved;
      if (videoDeviceId) setSelectedVideo(videoDeviceId);
      if (audioDeviceId) setSelectedAudio(audioDeviceId);
    } else if (safeReadStorage(MEDIA_CONSTRAINTS_KEY) !== null) {
      // Corrupt/unparseable entry — clear it so it stops failing on every load.
      safeRemoveStorage(MEDIA_CONSTRAINTS_KEY);
    }
  }, []);

  // Save device preferences when they change
  useEffect(() => {
    if (selectedVideo || selectedAudio) {
      safeWriteStorage(MEDIA_CONSTRAINTS_KEY, JSON.stringify({
        videoDeviceId: selectedVideo,
        audioDeviceId: selectedAudio
      }));
    }
  }, [selectedVideo, selectedAudio]);

  // Fetch available devices from server
  const fetchDevices = useCallback(async () => {
    try {
      const response = await api.get('/media/devices', { silent: true });
      setDevices(response);
      setDeviceError(null);

      // Reconcile against the latest selections, including saved preferences
      // loaded while this request was in flight.
      if (response.video.length > 0) {
        setSelectedVideo(current => response.video.some(device => device.id === current) ? current : response.video[0].id);
      }
      if (response.audio.length > 0) {
        setSelectedAudio(current => response.audio.some(device => device.id === current) ? current : response.audio[0].id);
      }
    } catch (err) {
      setDeviceError(`Failed to fetch devices: ${err.message}`);
    }
  }, []);

  const cleanupPlayback = useCallback((audioElement = audioRef.current) => {
    playbackGenerationRef.current += 1;
    streamingRef.current = false;
    if (deviceRestartTimerRef.current) clearTimeout(deviceRestartTimerRef.current);
    deviceRestartTimerRef.current = null;
    if (videoRef.current) videoRef.current.removeAttribute('src');
    if (audioElement) {
      audioElement.pause();
      audioElement.removeAttribute('src');
    }
    audioContextRef.current?.suspend?.()?.catch(() => {});
    if (animationFrameRef.current) cancelAnimationFrame(animationFrameRef.current);
    animationFrameRef.current = null;
    releaseAudioSession();
    setStreaming(false);
    setAudioLevel(0);
    setAudioNeedsInteraction(false);
  }, [releaseAudioSession]);

  // Set up audio level monitoring from audio element. An HTMLMediaElement can be
  // attached to only one MediaElementAudioSourceNode for its lifetime (Web Audio
  // spec) — the <audio> element here is never remounted, so the AudioContext and
  // its source node are built ONCE per element and reused across every stream
  // restart. A restart only resumes the existing context and restarts the meter
  // loop; the context itself is closed exclusively on unmount (see the cleanup
  // effect below).
  const setupAudioAnalyser = useCallback(async (audioElement, generation) => {
    if (animationFrameRef.current) {
      cancelAnimationFrame(animationFrameRef.current);
      animationFrameRef.current = null;
    }

    let audioContext = audioContextRef.current;
    let analyser = analyserRef.current;

    if (!audioContext || !mediaSourceRef.current) {
      // The graph is built BEFORE the session claim, on purpose: node
      // construction can throw (createMediaElementSource refuses an element
      // that is already wired to another source node), and a throw past the
      // claim would leave the document pinned output-only with no release left
      // to call. Building against a not-yet-resumed context is fine — only the
      // resume has to happen with the claim in force, so the context comes up
      // on the right session.
      audioContext = new (window.AudioContext || window.webkitAudioContext)();
      audioContextRef.current = audioContext;
      analyser = audioContext.createAnalyser();
      const source = audioContext.createMediaElementSource(audioElement);

      analyser.fftSize = 256;
      source.connect(analyser);
      source.connect(audioContext.destination); // Connect to speakers

      audioContextRef.current = audioContext;
      mediaSourceRef.current = source;
      analyserRef.current = analyser;
    }

    // One slot: a re-setup (device switch, stream restart) replaces the previous
    // claim rather than stranding it.
    claimAudioSession();

    // Bring the context up if it isn't running (browser autoplay policy, or
    // iOS's `'interrupted'` after a call/lock) — see lib/audioContext.js.
    await resumeAudioContext(audioContext).catch(() => {
      if (generation === playbackGenerationRef.current) setAudioNeedsInteraction(true);
    });

    if (generation !== playbackGenerationRef.current) {
      // A restart reuses this context; only silence it if no newer stream owns it.
      if (!streamingRef.current) audioContext.suspend?.()?.catch(() => {});
      return;
    }

    // Use time-domain data for better audio level detection
    const dataArray = new Uint8Array(analyser.fftSize);

    const updateLevel = () => {
      analyser.getByteTimeDomainData(dataArray);
      // Calculate RMS (root mean square) for accurate audio level
      let sum = 0;
      for (let i = 0; i < dataArray.length; i++) {
        const normalized = (dataArray[i] - 128) / 128;
        sum += normalized * normalized;
      }
      const rms = Math.sqrt(sum / dataArray.length);
      setAudioLevel(Math.min(rms * 3, 1)); // Scale up for visibility
      animationFrameRef.current = requestAnimationFrame(updateLevel);
    };

    updateLevel();
  }, [claimAudioSession]);

  // Enable audio with user interaction (for mobile browsers)
  const enableAudio = useCallback(async () => {
    if (audioRef.current && audioContextRef.current) {
      // Resume AudioContext — the whole point of this button, so it has to cover
      // every non-running state, not just `'suspended'`.
      const generation = playbackGenerationRef.current;
      await resumeAudioContext(audioContextRef.current).then(() => {
        if (generation !== playbackGenerationRef.current || !streamingRef.current) return;
        return audioRef.current?.play();
      }).then(() => {
        if (generation !== playbackGenerationRef.current) return;
        setAudioNeedsInteraction(false);
        setError(null);
      }).catch(err => {
        if (generation !== playbackGenerationRef.current) return;
        setAudioNeedsInteraction(true);
        setError(`Failed to enable audio: ${err.message}`);
      });
    }
  }, []);

  // Start media stream from server. `overrides` lets a caller (toggleVideo /
  // toggleAudio) post the value it JUST computed instead of the state var,
  // which a `useCallback` closes over from the render that created it — a
  // stale-closure restart would tell the server to keep streaming the OLD
  // enabled/disabled flag for one more round-trip.
  const startMedia = useCallback(async (overrides = {}) => {
    cleanupPlayback();
    setIsLoading(true);
    setError(null);
    setAudioNeedsInteraction(false);

    const video = overrides.video !== undefined ? overrides.video : videoEnabled;
    const audio = overrides.audio !== undefined ? overrides.audio : audioEnabled;

    // Start streaming on server
    const generation = ++playbackGenerationRef.current;
    const started = await api.post('/media/start', {
      videoDeviceId: overrides.videoDeviceId ?? selectedVideo,
      audioDeviceId: overrides.audioDeviceId ?? selectedAudio,
      video,
      audio
    }, { silent: true }).then(() => true).catch(err => {
      cleanupPlayback();
      setError(`Failed to start media: ${err.message}`);
      return false;
    }).finally(() => setIsLoading(false));
    if (generation === playbackGenerationRef.current && started) {
      streamingRef.current = true;
      setStreaming(true);
      setStreamRevision(revision => revision + 1);
    } else if (started) {
      api.post('/media/stop', undefined, { silent: true }).catch(() => {});
    }
  }, [videoEnabled, audioEnabled, selectedVideo, selectedAudio, cleanupPlayback]);

  // Set up media sources when streaming starts
  useEffect(() => {
    if (!streaming) return undefined;
    // Pausing the element (stopMedia, a restart, unmount) rejects an in-flight
    // play() with AbortError, and the rejection handler below sets up the
    // analyser anyway — which would CLAIM the audio session again just after
    // stopMedia released it, pinning the page output-only with nothing running
    // to hand it back. `active` drops both continuations once this effect run is
    // superseded.
    let active = true;
    const generation = playbackGenerationRef.current;

    const timestamp = Date.now();

    // Set video source to server stream
    if (videoRef.current && videoEnabled) {
      videoRef.current.src = `/api/media/video?t=${timestamp}`;
    }

    // Set audio source to server stream and set up analyzer
    if (audioRef.current && audioEnabled) {
      audioRef.current.src = `/api/media/audio?t=${timestamp}`;

      audioRef.current.play().then(() => {
        if (active) setupAudioAnalyser(audioRef.current, generation).catch(() => {});
      }).catch(() => {
        if (!active) return;
        // On mobile browsers, autoplay is often blocked - show interaction prompt
        setAudioNeedsInteraction(true);
        setupAudioAnalyser(audioRef.current, generation).catch(() => {}); // Set up analyser anyway for when user enables
      });
    }

    return () => {
      active = false;
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current.removeAttribute('src');
      }
      audioContextRef.current?.suspend?.()?.catch(() => {});
      if (animationFrameRef.current) cancelAnimationFrame(animationFrameRef.current);
      animationFrameRef.current = null;
      releaseAudioSession();
    };
  }, [streaming, streamRevision, videoEnabled, audioEnabled, setupAudioAnalyser, releaseAudioSession]);

  const stopMedia = useCallback(async () => {
    cleanupPlayback();
    await api.post('/media/stop', undefined, { silent: true }).catch(err => {
      setError(`Failed to stop server media: ${err.message}`);
    });
  }, [cleanupPlayback]);

  // Toggle video
  const toggleVideo = useCallback(() => {
    const newValue = !videoEnabled;
    setVideoEnabled(newValue);

    if (streaming) {
      // Restart stream with the NEW setting — startMedia's own closure over
      // videoEnabled is still the pre-toggle value in this render.
      startMedia({ video: newValue });
    }
  }, [videoEnabled, streaming, startMedia]);

  // Toggle audio
  const toggleAudio = useCallback(() => {
    const newValue = !audioEnabled;
    setAudioEnabled(newValue);

    if (streaming) {
      // Restart stream with the NEW setting — same stale-closure reason as above.
      startMedia({ audio: newValue });
    }
  }, [audioEnabled, streaming, startMedia]);

  // Fetch devices on mount
  useEffect(() => {
    void fetchDevices();
  }, [fetchDevices]);

  useEffect(() => {
    // React detaches refs before passive unmount cleanup.
    const audioElement = audioRef.current;
    return () => {
      const wasStreaming = streamingRef.current;
      cleanupPlayback(audioElement);
      if (wasStreaming) api.post('/media/stop', undefined, { silent: true }).catch(() => {});
    };
  }, [cleanupPlayback]);

  // Closing the tab or browser runs no React cleanup; pagehide fires there, so
  // stop host capture immediately (the server idle timer is the backstop).
  useEffect(() => {
    const onPageHide = () => {
      if (streamingRef.current) api.post('/media/stop', undefined, { silent: true, keepalive: true }).catch(() => {});
    };
    window.addEventListener('pagehide', onPageHide);
    return () => window.removeEventListener('pagehide', onPageHide);
  }, []);

  // The AudioContext and its MediaElementSourceNode are scoped to the <audio>
  // element's lifetime (setupAudioAnalyser builds them once and reuses them
  // across restarts), so they're closed only here — the element itself is
  // never remounted while this component is mounted.
  useEffect(() => {
    return () => {
      if (audioContextRef.current) {
        audioContextRef.current.close?.()?.catch(() => {});
        audioContextRef.current = null;
      }
      mediaSourceRef.current = null;
      analyserRef.current = null;
    };
  }, []);

  // Handle device change
  const handleDeviceChange = useCallback(async (type, deviceId) => {
    if (type === 'video') {
      setSelectedVideo(deviceId);
    } else {
      setSelectedAudio(deviceId);
    }

    // Restart stream with new device if currently streaming
    if (streaming) {
      // Small delay to let state update. Clear any pending restart first so
      // rapid device switches don't stack multiple startMedia() calls, and
      // so an unmount can cancel the last one (see cleanup effect below).
      if (deviceRestartTimerRef.current) clearTimeout(deviceRestartTimerRef.current);
      deviceRestartTimerRef.current = setTimeout(() => {
        deviceRestartTimerRef.current = null;
        startMedia({ [`${type}DeviceId`]: deviceId });
      }, 100);
    }
  }, [streaming, startMedia]);

  return (
    <div className="flex h-full flex-col">
      <PageHeader
        icon={Camera}
        title="Security Camera"
        subtitle="Turn your PortOS host into a remote security camera and microphone, accessible from your phone over Tailscale"
        actions={<>
          <button
            onClick={() => setShowSettings(s => !s)}
            aria-expanded={showSettings}
            className={`flex items-center gap-2 px-3 py-1.5 text-sm rounded-lg transition-colors ${
              showSettings
                ? 'bg-port-accent text-white'
                : 'bg-port-card border border-port-border text-gray-400 hover:text-white hover:border-port-accent/50'
            }`}
          >
            <Settings size={16} />
            <span className="max-sm:sr-only">Devices</span>
          </button>
        </>}
      />
      <div className="flex-1 min-h-0 overflow-auto p-4 md:p-6">

      {/* Error display */}
      {deviceError && (
        <Banner tone="error" size="lg" className="mb-6">{deviceError}</Banner>
      )}

      {error && (
        <Banner tone="error" size="lg" className="mb-6">{error}</Banner>
      )}

      {/* Audio interaction prompt for mobile browsers */}
      {audioNeedsInteraction && streaming && audioEnabled && (
        <Banner
          size="lg"
          align="center"
          icon={Volume2}
          title="Audio requires interaction"
          className="mb-6"
          actions={
            <button
              onClick={enableAudio}
              className="px-4 py-2 bg-port-warning text-white rounded-lg font-medium hover:bg-port-warning/80 transition-colors whitespace-nowrap"
            >
              Enable Audio
            </button>
          }
        >
          <p className="text-sm text-gray-400 mt-1">
            Your browser requires user interaction to enable audio playback
          </p>
        </Banner>
      )}

      {/* Settings panel */}
      {showSettings && (
        <div className="mb-6 p-4 bg-port-card border border-port-border rounded-xl">
          <h2 className="text-lg font-semibold text-white mb-4">Device Settings</h2>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {/* Video device selector */}
            <FormField
              labelClassName="block text-sm text-gray-400 mb-2"
              label={<><Camera size={14} className="inline mr-2" />Camera</>}
            >
              <select
                value={selectedVideo}
                onChange={(e) => handleDeviceChange('video', e.target.value)}
                className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white text-sm focus:outline-hidden focus:border-port-accent"
              >
                {devices.video.length === 0 ? (
                  <option value="">No cameras found</option>
                ) : (
                  devices.video.map((device) => (
                    <option key={device.id} value={device.id}>
                      {device.name}
                    </option>
                  ))
                )}
              </select>
            </FormField>

            {/* Audio device selector */}
            <FormField
              labelClassName="block text-sm text-gray-400 mb-2"
              label={<><Mic size={14} className="inline mr-2" />Microphone</>}
            >
              <select
                value={selectedAudio}
                onChange={(e) => handleDeviceChange('audio', e.target.value)}
                className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white text-sm focus:outline-hidden focus:border-port-accent"
              >
                {devices.audio.length === 0 ? (
                  <option value="">No microphones found</option>
                ) : (
                  devices.audio.map((device) => (
                    <option key={device.id} value={device.id}>
                      {device.name}
                    </option>
                  ))
                )}
              </select>
            </FormField>
          </div>
        </div>
      )}

      {/* Main content */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Video preview */}
        <div className="lg:col-span-2">
          <div className="bg-port-card border border-port-border rounded-xl overflow-hidden">
            <div className="aspect-video bg-black relative">
              {streaming && videoEnabled ? (
                <img
                  ref={videoRef}
                  alt="Server camera stream"
                  className="w-full h-full object-cover"
                />
              ) : (
                <div className="absolute inset-0 flex flex-col items-center justify-center text-gray-500">
                  <VideoOff size={48} className="mb-4" />
                  <p className="text-sm">
                    {!streaming ? 'Camera not started' : 'Camera disabled'}
                  </p>
                </div>
              )}
              {/* Hidden audio element for playback */}
              <audio ref={audioRef} crossOrigin="anonymous" style={{ display: 'none' }} />

              {/* Loading overlay */}
              {isLoading && (
                <div className="absolute inset-0 flex items-center justify-center bg-black/50">
                  <RefreshCw size={32} className="text-white animate-spin" />
                </div>
              )}
            </div>

            {/* Controls */}
            <div className="p-4 flex items-center justify-center gap-4">
              <button
                onClick={toggleVideo}
                disabled={!streaming}
                className={`p-3 rounded-full transition-colors ${
                  videoEnabled
                    ? 'bg-port-card border border-port-border text-white hover:bg-port-border'
                    : 'bg-port-error/20 text-port-error'
                } disabled:opacity-50 disabled:cursor-not-allowed`}
                title={videoEnabled ? 'Disable camera' : 'Enable camera'} aria-label={videoEnabled ? 'Disable camera' : 'Enable camera'}
              >
                {videoEnabled ? <Video size={20} /> : <VideoOff size={20} />}
              </button>

              <button
                onClick={toggleAudio}
                disabled={!streaming}
                className={`p-3 rounded-full transition-colors ${
                  audioEnabled
                    ? 'bg-port-card border border-port-border text-white hover:bg-port-border'
                    : 'bg-port-error/20 text-port-error'
                } disabled:opacity-50 disabled:cursor-not-allowed`}
                title={audioEnabled ? 'Mute microphone' : 'Unmute microphone'} aria-label={audioEnabled ? 'Mute microphone' : 'Unmute microphone'}
              >
                {audioEnabled ? <Mic size={20} /> : <MicOff size={20} />}
              </button>

              {!streaming ? (
                <button
                  onClick={startMedia}
                  disabled={isLoading}
                  className="px-6 py-3 bg-port-accent text-white rounded-full font-medium hover:bg-port-accent/80 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {isLoading ? 'Starting...' : 'Start Media'}
                </button>
              ) : (
                <button
                  onClick={stopMedia}
                  className="px-6 py-3 bg-port-error text-white rounded-full font-medium hover:bg-port-error/80 transition-colors"
                >
                  Stop Media
                </button>
              )}

              <button
                onClick={fetchDevices}
                disabled={isLoading}
                className="p-3 rounded-full bg-port-card border border-port-border text-gray-400 hover:text-white hover:bg-port-border transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                title="Refresh devices" aria-label="Refresh devices"
              >
                <RefreshCw size={20} className={isLoading ? 'animate-spin' : ''} />
              </button>
            </div>
          </div>
        </div>

        {/* Audio level and status */}
        <div className="space-y-4">
          {/* Audio level meter */}
          <div className="bg-port-card border border-port-border rounded-xl p-4">
            <div className="flex items-center gap-2 mb-4">
              <Volume2 size={20} className="text-port-accent" />
              <h2 className="font-semibold text-white">Audio Level</h2>
            </div>

            <div className="space-y-3">
              {/* Visual meter */}
              <ProgressBar
                percent={audioLevel * 100}
                label="Audio input level"
                role="meter"
                tone={audioLevel > 0.7 ? 'error' : audioLevel > 0.4 ? 'warning' : 'success'}
                size="md"
                duration={75}
              />

              {/* Level bars */}
              <div className="flex gap-1">
                {[...Array(20)].map((_, i) => (
                  <div
                    key={i}
                    className={`flex-1 h-8 rounded transition-colors ${
                      i / 20 < audioLevel
                        ? i < 12
                          ? 'bg-port-success'
                          : i < 16
                            ? 'bg-port-warning'
                            : 'bg-port-error'
                        : 'bg-port-border'
                    }`}
                  />
                ))}
              </div>

              <p className="text-sm text-gray-500 text-center">
                {!streaming
                  ? 'Start media to see audio levels'
                  : !audioEnabled
                    ? 'Microphone disabled'
                    : audioLevel > 0.1
                      ? 'Receiving audio'
                      : 'No audio detected'}
              </p>
            </div>
          </div>

          {/* Status info */}
          <div className="bg-port-card border border-port-border rounded-xl p-4">
            <h2 className="font-semibold text-white mb-4">Status</h2>
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-gray-400">Stream</span>
                <span className={`text-sm font-medium ${streaming ? 'text-port-success' : 'text-gray-500'}`}>
                  {streaming ? 'Active' : 'Inactive'}
                </span>
              </div>

              <div className="flex items-center justify-between">
                <span className="text-gray-400">Camera</span>
                <span className={`text-sm font-medium ${
                  streaming && videoEnabled ? 'text-port-success' : 'text-gray-500'
                }`}>
                  {streaming ? (videoEnabled ? 'On' : 'Off') : '-'}
                </span>
              </div>

              <div className="flex items-center justify-between">
                <span className="text-gray-400">Microphone</span>
                <span className={`text-sm font-medium ${
                  streaming && audioEnabled ? 'text-port-success' : 'text-gray-500'
                }`}>
                  {streaming ? (audioEnabled ? 'On' : 'Off') : '-'}
                </span>
              </div>
            </div>
          </div>
        </div>
      </div>
      </div>
    </div>
  );
}
