import { describe, it, expect } from 'vitest';
import {
  HOST_CONTROL_SOCKET_EVENTS,
  HOST_CONTROL_SOCKET_PREFIXES,
  HOST_CONTROL_SOCKET_EXEMPT_EVENTS,
  MAX_LOG_PROCESS_NAME_LENGTH,
  isHostControlSocketEvent,
  logProcessNameForError,
  resolveSocketErrorChannel,
} from './socketAccessPolicy.js';

describe('socketAccessPolicy', () => {
  describe('isHostControlSocketEvent', () => {
    it('classifies exact host-control events including fleet-host:subscribe', () => {
      expect(isHostControlSocketEvent('cos:subscribe')).toBe(true);
      expect(HOST_CONTROL_SOCKET_EVENTS.has('fleet-host:subscribe')).toBe(true);
      for (const event of HOST_CONTROL_SOCKET_EVENTS) {
        expect(isHostControlSocketEvent(event)).toBe(true);
      }
    });

    it('classifies prefix-gated events except explicit exemptions', () => {
      for (const prefix of HOST_CONTROL_SOCKET_PREFIXES) {
        expect(isHostControlSocketEvent(`${prefix}example`)).toBe(true);
      }
      for (const exempt of HOST_CONTROL_SOCKET_EXEMPT_EVENTS) {
        expect(isHostControlSocketEvent(exempt)).toBe(false);
      }
    });

    it('returns false for open events and non-string values', () => {
      expect(isHostControlSocketEvent('cos:unsubscribe')).toBe(false);
      expect(isHostControlSocketEvent('fleet-host:unsubscribe')).toBe(false);
      expect(isHostControlSocketEvent(null)).toBe(false);
      expect(isHostControlSocketEvent(undefined)).toBe(false);
      expect(isHostControlSocketEvent(42)).toBe(false);
    });
  });

  describe('logProcessNameForError', () => {
    it('preserves bounded strings and blanks non-strings or over-limit names', () => {
      expect(logProcessNameForError('portos-server')).toBe('portos-server');
      expect(logProcessNameForError('x'.repeat(MAX_LOG_PROCESS_NAME_LENGTH))).toBe('x'.repeat(MAX_LOG_PROCESS_NAME_LENGTH));
      expect(logProcessNameForError('x'.repeat(MAX_LOG_PROCESS_NAME_LENGTH + 1))).toBe('');
      expect(logProcessNameForError(42)).toBe('');
      expect(logProcessNameForError(undefined)).toBe('');
    });
  });

  describe('resolveSocketErrorChannel', () => {
    it.each([
      ['shell:start', { sessionId: 's1' }, ['shell:error', { sessionId: 's1' }]],
      ['shell:input', { sessionId: 99 }, ['shell:error', { sessionId: undefined }]],
      ['iterm:attach', { id: 'iterm-1' }, ['iterm:error', { id: 'iterm-1' }]],
      ['iterm:input', { id: 99 }, ['iterm:error', { id: undefined }]],
      ['generated-preview:open', { requestId: 'r1', sessionId: 's1' }, ['generated-preview:error', { requestId: 'r1', sessionId: 's1' }]],
      ['browser-live:open', { viewId: 'v1' }, ['browser-live:error', { viewId: 'v1' }]],
      ['browser-live:ack', { viewId: 7 }, ['browser-live:error', { viewId: undefined }]],
      ['voice:realtime:start', {}, ['voice:realtime:state', { active: false }]],
      ['voice:call:attach', {}, ['voice:error', { stage: 'call' }]],
      ['voice:capture:start', {}, ['voice:error', { stage: 'capture' }]],
      ['voice:dictation:set', {}, ['voice:error', { stage: 'voice' }]],
      ['standardize:start', {}, ['standardize:complete', { success: false }]],
      ['detect:start', {}, ['detect:complete', { success: false }]],
      ['logs:subscribe', { processName: 'portos' }, ['logs:error', { processName: 'portos' }]],
      ['logs:unsubscribe', { processName: 42 }, ['logs:error', { processName: '' }]],
      ['agent-processes:subscribe', {}, ['agent-processes:error', {}]],
      ['processes:subscribe', {}, ['processes:error', {}]],
      ['command:subscribe', {}, ['command:error', {}]],
      ['app:update', { appId: 'app-1' }, ['app:update:error', { appId: 'app-1' }]],
      ['app:deploy', { appId: 7 }, ['app:deploy:error', { appId: undefined }]],
      ['fleet-host:subscribe', undefined, ['fleet-host:subscribe:error', {}]],
      ['error:recover', { code: 'E_TEST' }, ['error:recover:error', {}]],
    ])('routes %s to %j', (event, payload, expected) => {
      expect(resolveSocketErrorChannel(event, payload)).toEqual(expected);
    });
  });
});
