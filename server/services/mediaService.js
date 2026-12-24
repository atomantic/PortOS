import { spawn } from '../lib/childProcess.js';
import { PassThrough } from 'node:stream';
import { registerShutdownHook } from '../lib/lifecycle/shutdownHooks.js';
import { ServerError } from '../lib/errorHandler.js';
import { isHostShuttingDown } from '../lib/hostShutdown.js';
import { createChildStopTracker } from '../lib/childStopTracker.js';
import { safeChildProcessOptions } from '../lib/processEnv.js';

let videoProcess = null;
let audioProcess = null;
let videoStream = null;
let audioStream = null;
let devices = { video: [], audio: [] };
const DEVICE_PROBE_TIMEOUT_MS = 10_000;
const MAX_DEVICE_OUTPUT_BYTES = 1024 * 1024;
const captureStops = createChildStopTracker();
// A capture with no attached viewer (closed tab, dropped network, a start that
// is never followed by a stream request) must not keep the camera or mic on.
const VIEWER_IDLE_GRACE_MS = 30_000;
const viewerCounts = { video: 0, audio: 0 };
const idleTimers = { video: null, audio: null };

async function listDevices() {
  return new Promise((resolve, reject) => {
    const ffmpeg = spawn('ffmpeg', [
      '-f', 'avfoundation',
      '-list_devices', 'true',
      '-i', ''
    ], { ...safeChildProcessOptions(), stdio: ['ignore', 'ignore', 'pipe'] });

    let output = '';
    let settled = false;
    const finish = (err) => {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      ffmpeg.stderr.off('data', onData);
      if (err) reject(err);
      return true;
    };
    const onData = (data) => {
      if (Buffer.byteLength(output) + data.length > MAX_DEVICE_OUTPUT_BYTES) {
        finish(new Error('Media device probe output exceeded limit'));
        ffmpeg.kill('SIGKILL');
        return;
      }
      output += data.toString();
    };
    const timer = setTimeout(() => {
      finish(new Error('Media device probe timed out'));
      ffmpeg.kill('SIGKILL');
    }, DEVICE_PROBE_TIMEOUT_MS);
    ffmpeg.stderr.on('data', onData);

    ffmpeg.once('close', () => {
      if (!finish()) return;
      const videoDevices = [];
      const audioDevices = [];

      const lines = output.split('\n');
      let inVideoSection = false;
      let inAudioSection = false;

      for (const line of lines) {
        if (line.includes('AVFoundation video devices:')) {
          inVideoSection = true;
          inAudioSection = false;
          continue;
        }
        if (line.includes('AVFoundation audio devices:')) {
          inVideoSection = false;
          inAudioSection = true;
          continue;
        }

        const match = line.match(/\[(\d+)\] (.+)/);
        if (match) {
          const [, id, name] = match;
          if (inVideoSection && !name.includes('Capture screen')) {
            videoDevices.push({ id, name: name.trim() });
          } else if (inAudioSection) {
            audioDevices.push({ id, name: name.trim() });
          }
        }
      }

      devices = { video: videoDevices, audio: audioDevices };
      resolve(devices);
    });

    ffmpeg.once('error', err => finish(err));
  });
}

function clearIdleTimer(kind) {
  if (idleTimers[kind]) clearTimeout(idleTimers[kind]);
  idleTimers[kind] = null;
}

function armIdleStop(kind) {
  clearIdleTimer(kind);
  if (viewerCounts[kind] > 0) return;
  const timer = setTimeout(() => {
    idleTimers[kind] = null;
    if (viewerCounts[kind] > 0) return;
    console.log(`⏹️ No ${kind} viewers for ${VIEWER_IDLE_GRACE_MS / 1000}s, stopping capture`);
    try {
      if (kind === 'video') stopVideoStream();
      else stopAudioStream();
    } catch (err) {
      console.error(`❌ Idle ${kind} stop failed: ${err.message}`);
    }
  }, VIEWER_IDLE_GRACE_MS);
  timer.unref?.();
  idleTimers[kind] = timer;
}

// Register a stream consumer; the returned release is idempotent so a request
// that closes twice is only counted once.
function addViewer(kind) {
  viewerCounts[kind] += 1;
  clearIdleTimer(kind);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    viewerCounts[kind] -= 1;
    const active = kind === 'video' ? isVideoStreaming() : isAudioStreaming();
    if (viewerCounts[kind] === 0 && active) armIdleStop(kind);
  };
}

function startVideoStream(deviceId = '0') {
  if (isHostShuttingDown()) throw new ServerError('Media capture is shutting down', { status: 503 });
  if (!/^\d+$/.test(deviceId)) throw new ServerError('Invalid device ID', { status: 400, code: 'VALIDATION_ERROR' });
  if (videoProcess) {
    stopVideoStream();
  }

  const stream = new PassThrough();

  // Use MJPEG format for compatibility and low latency
  const child = spawn('ffmpeg', [
    '-f', 'avfoundation',
    '-video_size', '1280x720',
    '-framerate', '30',
    '-i', `${deviceId}:none`,
    '-f', 'mjpeg',
    '-q:v', '5',
    '-'
  ], safeChildProcessOptions());
  videoProcess = child;
  videoStream = stream;
  armIdleStop('video');

  child.stdout.pipe(stream);

  child.stderr.on('data', (data) => {
    const msg = data.toString();
    if (!msg.includes('frame=') && !msg.includes('fps=')) {
      console.log(`📹 FFmpeg video: ${msg.trim()}`);
    }
  });

  child.on('error', (err) => {
    console.error(`❌ Video stream error: ${err.message}`);
    stream.end();
    if (videoProcess === child) videoProcess = null;
    if (videoStream === stream) videoStream = null;
  });

  child.on('close', () => {
    console.log('📹 Video stream stopped');
    if (videoProcess === child) videoProcess = null;
    if (videoStream === stream) videoStream = null;
  });

  return stream;
}

function startAudioStream(deviceId = '0') {
  if (isHostShuttingDown()) throw new ServerError('Media capture is shutting down', { status: 503 });
  if (!/^\d+$/.test(deviceId)) throw new ServerError('Invalid device ID', { status: 400, code: 'VALIDATION_ERROR' });
  if (audioProcess) {
    stopAudioStream();
  }

  const stream = new PassThrough();

  // Use WebM format with Opus codec for web compatibility
  const child = spawn('ffmpeg', [
    '-f', 'avfoundation',
    '-i', `:${deviceId}`,
    '-f', 'webm',
    '-acodec', 'libopus',
    '-ac', '1',
    '-ar', '48000',
    '-b:a', '128k',
    '-'
  ], safeChildProcessOptions());
  audioProcess = child;
  audioStream = stream;
  armIdleStop('audio');

  child.stdout.pipe(stream);

  child.stderr.on('data', (data) => {
    const msg = data.toString();
    if (!msg.includes('frame=') && !msg.includes('size=')) {
      console.log(`🎤 FFmpeg audio: ${msg.trim()}`);
    }
  });

  child.on('error', (err) => {
    console.error(`❌ Audio stream error: ${err.message}`);
    stream.end();
    if (audioProcess === child) audioProcess = null;
    if (audioStream === stream) audioStream = null;
  });

  child.on('close', () => {
    console.log('🎤 Audio stream stopped');
    if (audioProcess === child) audioProcess = null;
    if (audioStream === stream) audioStream = null;
  });

  return stream;
}

function stopCapture(proc, stream, label) {
  if (!proc) return;
  // Keep draining FFmpeg output during SIGTERM grace without writing into
  // the capture stream after it has ended.
  proc.stdout.unpipe(stream);
  proc.stdout.resume();
  stream.end();
  captureStops.stop(proc, label);
}

function stopVideoStream() {
  clearIdleTimer('video');
  const proc = videoProcess;
  const stream = videoStream;
  videoProcess = null;
  videoStream = null;
  stopCapture(proc, stream, 'FFmpeg video capture');
}

function stopAudioStream() {
  clearIdleTimer('audio');
  const proc = audioProcess;
  const stream = audioStream;
  audioProcess = null;
  audioStream = null;
  stopCapture(proc, stream, 'FFmpeg audio capture');
}

function stopAll() {
  try {
    stopVideoStream();
  } finally {
    stopAudioStream();
  }
}

function isVideoStreaming() {
  return videoProcess !== null && videoStream !== null;
}

function isAudioStreaming() {
  return audioProcess !== null && audioStream !== null;
}

function getVideoStream() {
  return videoStream;
}

function getAudioStream() {
  return audioStream;
}

export default {
  listDevices,
  startVideoStream,
  startAudioStream,
  stopVideoStream,
  stopAudioStream,
  stopAll,
  addViewer,
  drainCaptureStops: captureStops.drain,
  isVideoStreaming,
  isAudioStreaming,
  getVideoStream,
  getAudioStream,
};

registerShutdownHook('mediaCapture:stop', stopAll);
registerShutdownHook('mediaCapture:drain', captureStops.drain);
