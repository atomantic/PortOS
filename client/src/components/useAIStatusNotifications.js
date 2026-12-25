/**
 * Subscribes to AI operation status events.
 *
 * Use when: Wire once to surface AI run lifecycle as toasts.
 */

import { useEffect, useRef } from 'react';
import toast from './ui/Toast';
import { subscribeSocketEvent } from '../hooks/useSocketEvent';

/**
 * Subscribe to server-side AI operation status events and render them as
 * live-updating toasts so the user can see what AI providers/models are
 * being called, when a model is being loaded into memory, and when each
 * call finishes.
 *
 * Phases (from server/services/aiStatusEvents.js):
 *   start          — request kicked off
 *   model:loading  — provider auto-loading a model (slow, always show)
 *   model:loaded   — model is in memory and ready
 *   complete       — call finished
 *   error          — call failed
 *
 * UX rules:
 *   - Each op id maps to one toast; phases mutate the same toast.
 *   - Only explicit foreground ops (`silent: false`, `localOnly: false`) render
 *     global toasts; silent/background and local-only ops are ignored across
 *     every phase (they still reach `ai:status` subscribers and server logs).
 *   - Foreground ops render from the start so the user sees live progress,
 *     model loads, completion, and errors for explicit actions.
 */
export function useAIStatusNotifications() {
  // Foreground op IDs that have opened a loading toast.
  const openedOpsRef = useRef(new Set());

  useEffect(() => {
    const phaseIcon = {
      start: '🤖',
      'model:loading': '📦',
      'model:loaded': '✅',
      complete: '✓',
      error: '✕'
    };

    const showLoading = (event) => {
      openedOpsRef.current.add(event.id);
      toast.loading(event.message, { id: event.id, icon: phaseIcon[event.phase] || '🤖' });
    };

    const handleStatus = (event) => {
      if (!event || event.localOnly || event.silent) return;

      if (event.phase === 'start' || event.phase === 'model:loading' || event.phase === 'model:loaded') {
        showLoading(event);
        return;
      }

      if (event.phase === 'complete') {
        if (openedOpsRef.current.has(event.id)) {
          // Update the existing toast to a brief success that auto-dismisses.
          toast.success(event.message, { id: event.id, duration: 2500 });
        }
        openedOpsRef.current.delete(event.id);
        return;
      }

      if (event.phase === 'error') {
        openedOpsRef.current.delete(event.id);
        toast.error(event.message || 'AI call failed', { id: event.id, duration: 6000, icon: '✕' });
      }
    };

    const stopAiStatus = subscribeSocketEvent('ai:status', handleStatus);
    return () => {
      stopAiStatus();
      openedOpsRef.current.clear();
    };
  }, []);
}
