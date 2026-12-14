/** Operational health and shared readiness observation Socket.IO contracts. */

import { SOCKET_EVENT_ROOMS } from './rooms.js';

export const READINESS_SOCKET_CONTRACTS = {
  'system:health:changed': {
    room: SOCKET_EVENT_ROOMS['system:health:changed'],
    direction: 'server-to-client',
    summary: 'Invalidate health after a service change or changed shared readiness sample.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'auth:password-risk:changed': {
    direction: 'server-to-client',
    summary: 'Public password posture after a password change. The risk revision stays in the gated API.',
    payloadSchema: { type: 'object', required: ['enabled'], properties: { enabled: { type: 'boolean' } }, additionalProperties: false },
  },
  'capabilities:changed': {
    room: SOCKET_EVENT_ROOMS['capabilities:changed'],
    direction: 'server-to-client',
    summary: 'Invalidate capabilities after a persisted change or changed readiness sample.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'browser:changed': {
    direction: 'server-to-client',
    summary: 'Shared browser snapshot or read failure changed; reread the cached status.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'browser:subscribe': {
    direction: 'client-to-server',
    summary: 'Observe external browser state while the Browser view is mounted; never launches or navigates.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'browser:unsubscribe': {
    direction: 'client-to-server',
    summary: 'Release browser observation; the last subscriber stops the observer.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'loaded-models:subscribe': {
    direction: 'client-to-server',
    summary: 'Start shared observation while a viewer is mounted.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'loaded-models:unsubscribe': {
    direction: 'client-to-server',
    summary: 'Release observation; the last viewer stops sampling.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'loaded-models:changed': {
    direction: 'server-to-client',
    summary: 'Shared sample changed or failed; reconcile through the existing status endpoint.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'voice-readiness:subscribe': {
    direction: 'client-to-server',
    summary: 'Start shared observation while a viewer is mounted.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'voice-readiness:unsubscribe': {
    direction: 'client-to-server',
    summary: 'Release observation; the last viewer stops sampling.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'voice-readiness:changed': {
    direction: 'server-to-client',
    summary: 'Shared sample changed or failed; reconcile through the existing status endpoint.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'provider-readiness:subscribe': {
    direction: 'client-to-server',
    summary: 'Start shared observation while a viewer is mounted.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'provider-readiness:unsubscribe': {
    direction: 'client-to-server',
    summary: 'Release observation; the last viewer stops sampling.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'provider-readiness:changed': {
    room: SOCKET_EVENT_ROOMS['provider-readiness:changed'],
    direction: 'server-to-client',
    summary: 'Shared sample changed or failed; reconcile through the existing status endpoint.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'provider-status:subscribe': {
    direction: 'client-to-server',
    summary: 'Start shared observation while a viewer is mounted.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'provider-status:unsubscribe': {
    direction: 'client-to-server',
    summary: 'Release observation; the last viewer stops sampling.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'provider-status:changed': {
    direction: 'server-to-client',
    summary: 'Shared sample changed or failed; reconcile through the existing status endpoint.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'codex-account:subscribe': {
    direction: 'client-to-server',
    summary: 'Start shared Codex account observation with operator authority.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'codex-account:unsubscribe': {
    direction: 'client-to-server',
    summary: 'Release observation; the last viewer stops sampling.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'codex-account:changed': {
    direction: 'server-to-client',
    summary: 'Shared sample changed or failed; reconcile through the existing status endpoint.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'readiness:subscribe': {
    direction: 'client-to-server',
    summary: 'Observe health and capability readiness while a view is mounted.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'readiness:unsubscribe': {
    direction: 'client-to-server',
    summary: 'Release readiness observation; the last subscriber stops the observer.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
};
