/** Defines POST benchmark forms and validates and identifies compatible benchmark runs. */

import { ServerError } from '../../lib/errorHandler.js';
import {
  BENCHMARK_CADENCE_DAYS,
  POST_BENCHMARK_PROTOCOL,
  getPostBenchmarkForm,
  benchmarkCompatibility,
  isBenchmarkSession,
} from '../../lib/post/postBenchmark.js';
import { getPostSessions } from './postSessionHistory.js';

export {
  BENCHMARK_CADENCE_DAYS,
  POST_BENCHMARK_PROTOCOL,
  getPostBenchmarkForm,
  benchmarkCompatibility,
  isBenchmarkSession,
};

// Scorer versions retired by a scoring-contract change (e.g. v1 → v2's fixed
// weights/timeLimit) but still ACCEPTABLE on submit — never rejected/lost —
// so an in-flight benchmark run started under the old formula (client
// fetched the old protocol before a server upgrade landed mid-session) can
// still be saved after the upgrade (issue #4442 codex review; mirrors the
// PROMPT_VERSIONS/integrity-snapshot cross-version pattern in
// taskPromptDefaults.js). Task/config shape is unchanged across scorer versions —
// only the scoring formula moved — so accepting it costs nothing: the
// submission is scored under the CURRENT rules regardless (submitPostSession
// only branches on `sessionData.benchmark` truthiness, not on which scorer
// version it names), and its stored scorerVersion is preserved as submitted,
// so benchmarkCompatibility() still correctly excludes it from the current
// trend as legacy rather than silently blending two formulas together.
const PREVIOUS_BENCHMARK_SCORER_VERSIONS = Object.freeze(['post-deterministic-v1']);

const cloneBenchmarkProtocol = (protocol) => JSON.parse(JSON.stringify(protocol));

export function resolveBenchmarkDrillConfig(benchmark, type) {
  const form = benchmark?.protocolId === POST_BENCHMARK_PROTOCOL.protocolId
    && benchmark?.protocolVersion === POST_BENCHMARK_PROTOCOL.protocolVersion
    ? getPostBenchmarkForm(benchmark.formId)
    : null;
  const task = Number.isInteger(benchmark?.taskIndex)
    ? form?.tasks?.[benchmark.taskIndex] ?? null
    : null;
  if (!task || task.type !== type) {
    throw new ServerError('Benchmark drill request does not match its registered protocol form', {
      status: 400,
      code: 'INVALID_BENCHMARK',
    });
  }
  return { ...task.config };
}

export async function getPostBenchmarkProtocol() {
  const sessions = await getPostSessions();
  const lastBenchmark = sessions
    .filter((session) => session?.benchmark?.protocolId === POST_BENCHMARK_PROTOCOL.protocolId && session?.status !== 'lapsed')
    .at(-1);
  const lastIndex = lastBenchmark
    ? POST_BENCHMARK_PROTOCOL.forms.findIndex((form) => form.formId === lastBenchmark.benchmark.formId)
    : -1;
  const nextIndex = lastIndex >= 0
    ? (lastIndex + 1) % POST_BENCHMARK_PROTOCOL.forms.length
    : 0;
  const nextForm = POST_BENCHMARK_PROTOCOL.forms[nextIndex];
  return { ...cloneBenchmarkProtocol(POST_BENCHMARK_PROTOCOL), nextFormId: nextForm.formId };
}

export function assertBenchmarkSession(benchmark, tasks, modules) {
  if (!benchmark) return;
  // Accept the current scorer version OR a recognized-but-retired one — see
  // PREVIOUS_BENCHMARK_SCORER_VERSIONS. Rejecting an in-flight run just
  // because the server's scorer version moved on mid-session would lose the
  // user's completed work; the form/task shape hasn't changed, only scoring.
  const versionRecognized = benchmark.scorerVersion === POST_BENCHMARK_PROTOCOL.scorerVersion
    || PREVIOUS_BENCHMARK_SCORER_VERSIONS.includes(benchmark.scorerVersion);
  const form = benchmark.protocolId === POST_BENCHMARK_PROTOCOL.protocolId
    && benchmark.protocolVersion === POST_BENCHMARK_PROTOCOL.protocolVersion
    && versionRecognized
    ? getPostBenchmarkForm(benchmark.formId)
    : null;
  const expectedModules = form ? [...new Set(form.tasks.map((task) => task.domain))] : [];
  const modulesMatch = expectedModules.length === modules.length
    && expectedModules.every((module) => modules.includes(module));
  const tasksMatch = form
    && tasks.length === form.tasks.length
    && form.tasks.every((expected, index) => {
      const actual = tasks[index];
      return actual?.type === expected.type
        && Object.entries(expected.config).every(([key, value]) => actual.config?.[key] === value);
    });
  if (!form || !modulesMatch || !tasksMatch) {
    throw new ServerError('Benchmark session does not match its registered protocol form', {
      status: 400,
      code: 'INVALID_BENCHMARK',
    });
  }
}
