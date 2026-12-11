import { useMemo } from 'react';
import toast from '../ui/Toast';
import {
  startFeatureAgent,
  pauseFeatureAgent,
  resumeFeatureAgent,
  stopFeatureAgent,
  triggerFeatureAgent,
} from '../../services/apiAgents.js';

export const LONG_TOASTS = {
  start: 'Feature agent activated',
  pause: 'Feature agent paused',
  resume: 'Feature agent resumed',
  stop: 'Feature agent stopped',
};

export const SHORT_TOASTS = {
  start: 'Activated',
  pause: 'Paused',
  resume: 'Resumed',
  stop: 'Stopped',
};

const FAILURES = {
  start: 'Couldn’t activate feature agent',
  pause: 'Couldn’t pause feature agent',
  resume: 'Couldn’t resume feature agent',
  stop: 'Couldn’t stop feature agent',
};

// Resolved at call time so a partial module mock only fails the action it lacks.
const LIFECYCLE = {
  start: (...a) => startFeatureAgent(...a),
  pause: (...a) => pauseFeatureAgent(...a),
  resume: (...a) => resumeFeatureAgent(...a),
  stop: (...a) => stopFeatureAgent(...a),
};

/**
 * Start/pause/resume/stop/trigger handlers shared by the list and detail pages.
 * `applyAgent(id, patch)` merges the server's returned agent into the page's own state;
 * `toasts` is the page's success wording (LONG_TOASTS or SHORT_TOASTS).
 */
export default function useFeatureAgentActions(applyAgent, toasts = LONG_TOASTS) {
  return useMemo(() => {
    const lifecycle = (name) => (id) => {
      LIFECYCLE[name](id, { silent: true })
        .then(agent => { applyAgent(id, agent); toast.success(toasts[name]); })
        .catch(err => toast.error(err.message || FAILURES[name]));
    };
    return {
      onStart: lifecycle('start'),
      onPause: lifecycle('pause'),
      onResume: lifecycle('resume'),
      onStop: lifecycle('stop'),
      onTrigger: (id) => {
        triggerFeatureAgent(id, { silent: true }).then(result => {
          if (result?.triggered === false) {
            toast.error(result.reason || 'Run could not be started');
            return;
          }
          if (result?.agent) applyAgent(id, result.agent);
          toast.success('Run started');
        }).catch(err => toast.error(err.message || 'Couldn’t start feature agent run'));
      },
    };
  }, [applyAgent, toasts]);
}
