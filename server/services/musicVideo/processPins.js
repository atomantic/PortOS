/**
 * Process pins for Cast & Sets, autonomous and production runs.
 *
 * A working stage or run records the server process that may dispatch for it.
 * Only this process knows its own id, so only the server can tell a restart
 * (`interrupted`) from work still running here. The helpers are read-time only:
 * never persist their result. They live here so a project read does not load
 * the stage orchestrators or the autonomous execution graph (#17576).
 */

import { randomUUID } from 'node:crypto';
import { matchesCastAndSetsStage, presentCastAndSets } from './cast/castAndSets.js';
import { presentProductionPilot } from './production/productionPilot.js';

export const CAST_SETS_PROCESS_ID = `proc-${randomUUID()}`;
export const AUTONOMOUS_PROCESS_ID = `proc-${randomUUID()}`;
export const PRODUCTION_PROCESS_ID = `proc-${randomUUID()}`;

/** Test seam: this process's Cast & Sets pin. */
export const __castAndSetsProcessId = () => CAST_SETS_PROCESS_ID;

/**
 * The continuations waiting for a maintenance hold to end: project id → `{ controller, expected }`
 * for Cast & Sets, run id → controller for auto-review. In memory only, so a restart shows none.
 */
export const CAST_SETS_HOLD_WAITS = new Map();
export const AUTO_REVIEW_HOLD_WAITS = new Map();

const waitsOutHold = (run) => run.status === 'running' && AUTO_REVIEW_HOLD_WAITS.has(run.id);

/** `waitingForMaintenance` on each auto-review a hold has paused; reader-only — never persist the result. */
export const presentProjectAutoReviews = (project) => (project?.autoReviews?.some(waitsOutHold)
  ? { ...project, autoReviews: project.autoReviews.map((run) => (waitsOutHold(run) ? { ...run, waitingForMaintenance: true } : run)) }
  : project);

/** The run as the client sees it: `interrupted` when it was pinned to a previous server process. */
export const presentAutonomousRun = (run) => (run
  ? { ...run, interrupted: run.status === 'running' && run.processId !== AUTONOMOUS_PROCESS_ID }
  : null);

/** `presentAutonomousRun` for a project read; reader-only — never persist the result. */
export const presentProjectAutonomousRun = (project) => (project?.autonomousRun
  ? { ...project, autonomousRun: presentAutonomousRun(project.autonomousRun) }
  : project);

/** Test seam: this process's autonomous-run pin. */
export const __autonomousProcessId = () => AUTONOMOUS_PROCESS_ID;

/**
 * The project as a client reads its Cast & Sets stage. Not for write paths —
 * never persist the result.
 */
export const presentProjectCastAndSets = (project) => {
  if (!project?.castAndSets) return project;
  const waiting = matchesCastAndSetsStage(project.castAndSets, CAST_SETS_HOLD_WAITS.get(project.id)?.expected);
  return { ...project, castAndSets: { ...presentCastAndSets(project.castAndSets, CAST_SETS_PROCESS_ID), ...(waiting ? { waitingForMaintenance: true } : {}) } };
};

/** A production run as the client reads it: `interrupted` after a restart, with each pilot's review state. */
export const presentProductionRun = (run, project) => ({ ...run,
  interrupted: run.status === 'running' && run.processId !== PRODUCTION_PROCESS_ID,
  ...(run.pilot ? { pilot: { ...run.pilot, scenes: (run.pilot.scenes || []).map((pilot) => presentProductionPilot(project, pilot)) } } : {}),
});

/** `presentProductionRun` for a project read; reader-only — never persist the result. */
export const presentProjectProductionRuns = (project) => (Array.isArray(project?.productionRuns)
  ? { ...project, productionRuns: project.productionRuns.map((run) => presentProductionRun(run, project)) }
  : project);
