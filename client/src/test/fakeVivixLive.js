/**
 * Browser stand-ins for one Vivix live avatar session: the TRTC player, the control socket and MediaRecorder.
 */

import { vi } from 'vitest';

export const FAKE_LIVE_SESSION = {
  sessionId: 'sess_1', control: { url: 'wss://control.example.test/s', clientSecret: 'secret' },
  trtc: { sdkAppId: 1, roomId: 'room', userId: 'viewer', userSig: 'sig', publisherUserId: 'avatar' },
};

/** Installs the fakes; `showAvatar()` plays the first video frame and `sockets` lists the control sockets opened. */
export function installFakeVivixLive() {
  const sockets = [];
  const listeners = {};
  class FakeSocket {
    static OPEN = 1;
    constructor(url) { this.url = url; this.readyState = 1; this.listeners = {}; sockets.push(this); }
    addEventListener(type, fn) { this.listeners[type] = fn; }
    send() {}
    // Both ends closing the connection reach the page as the same event.
    close() { this.readyState = 3; this.listeners.close?.(); }
    receive(event) { this.listeners.message({ data: JSON.stringify(event) }); }
  }
  class FakeRecorder {
    static isTypeSupported = () => true;
    constructor() { this.state = 'inactive'; this.mimeType = 'video/webm'; this.listeners = {}; }
    addEventListener(type, fn) { this.listeners[type] = fn; }
    start() { this.state = 'recording'; }
    stop() {
      this.state = 'inactive';
      this.listeners.dataavailable({ data: new Blob(['frame'], { type: 'video/webm' }) });
      this.listeners.stop();
    }
  }
  const rtc = {
    on: vi.fn((type, fn) => { listeners[type] = fn; }), enterRoom: vi.fn(async () => {}), exitRoom: vi.fn(async () => {}), destroy: vi.fn(),
    startRemoteVideo: vi.fn(), getVideoTrack: vi.fn(() => ({ kind: 'video' })), getAudioTrack: vi.fn(() => ({ kind: 'audio' })),
  };
  window.TRTC = {
    create: () => rtc, TYPE: { SCENE_RTC: 'rtc' },
    EVENT: { REMOTE_VIDEO_AVAILABLE: 'remote-video', FIRST_VIDEO_FRAME: 'first-frame', AUTOPLAY_FAILED: 'autoplay-failed' },
  };
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('MediaRecorder', FakeRecorder);
  vi.stubGlobal('MediaStream', class { constructor(tracks) { this.tracks = tracks; } });
  return { rtc, sockets, showAvatar: () => listeners['first-frame']() };
}

export function removeFakeVivixLive() {
  delete window.TRTC;
  vi.unstubAllGlobals();
}
