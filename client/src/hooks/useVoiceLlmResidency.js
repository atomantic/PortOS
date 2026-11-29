/**
 * Whether the saved Voice LLM is resident in memory, kept current from socket events and turn stages.
 *
 * With `autoPreload`, an opened voice agent surface warms an unloaded local LLM right away (mirroring AvatarForcing's autoStart) so the first reply skips the cold load.
 */

import { useEffect, useRef } from 'react';
import { getVoiceLlmResidency, preloadVoiceLlm } from '../services/apiVoice';
import { useSocketResource } from './useSocketResource';

// The second event marks a warm-up starting or finishing a model load.
const LOADED_EVENTS = ['loaded-models:changed', 'voice:llm:residency:changed'];
const TURN_STAGES = new Set(['loading', 'thinking', 'speaking']);
const MIC_STAGES = new Set(['listening', 'handsfree', 'capturing']);

/**
 * @param {{ provider: string, model: string, stage?: string, enabled?: boolean, autoPreload?: boolean }} args
 * @returns {'loaded'|'loading'|'unloaded'|'offline'|'unknown'|null} null until the first read lands.
 */
export default function useVoiceLlmResidency({ provider, model, stage, enabled = true, autoPreload = false }) {
  const resourceKey = `${provider}|${model}`;
  const { data, refetch } = useSocketResource(
    ({ signal }) => getVoiceLlmResidency({ silent: true, signal }),
    { namespace: 'loaded-models', events: LOADED_EVENTS, resourceKey, enabled },
  );

  // A finished turn is the moment a cold model became (or stopped being) resident;
  // llama.cpp's idle release is not on the loaded-models room, so re-read here.
  const prevStageRef = useRef(stage);
  useEffect(() => {
    const prev = prevStageRef.current;
    prevStageRef.current = stage;
    if (enabled && TURN_STAGES.has(prev) && !TURN_STAGES.has(stage)) refetch();
  }, [stage, enabled, refetch]);

  // Warm an unloaded local LLM once per opened surface / model choice, and again if
  // the user opens the mic after an idle unload. Never reloads while idle after an
  // eviction, and the server-side preload skips hosted providers automatically.
  const preloadedKeyRef = useRef(null);
  const wasLoadedRef = useRef(false);
  useEffect(() => {
    if (!autoPreload || !enabled) return;
    if (data?.state === 'loaded') {
      wasLoadedRef.current = true;
      return;
    }
    if (data?.state !== 'unloaded') return;
    const isFreshChoice = preloadedKeyRef.current !== resourceKey;
    const isMicWakeAfterEvict = wasLoadedRef.current && MIC_STAGES.has(stage);
    if (!isFreshChoice && !isMicWakeAfterEvict) return;
    preloadedKeyRef.current = resourceKey;
    wasLoadedRef.current = false;
    preloadVoiceLlm({ silent: true }).catch(() => {});
  }, [autoPreload, enabled, data?.state, resourceKey, stage]);

  if (!enabled) return null;
  if (stage === 'loading') return 'loading';
  return data?.state ?? null;
}
