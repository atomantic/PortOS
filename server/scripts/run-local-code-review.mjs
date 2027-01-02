#!/usr/bin/env node

/**
 * Auth-independent local-review bridge for unattended claim agents.
 * Reads one JSON request from stdin and writes the service result to stdout.
 */
import { getCodeReviewDefaults, pickAvailableReviewerGroups, reportReviewerFailure, reportReviewerSuccess, runLocalClaimCommentReview, runLocalCodeReview } from '../services/codeReview.js';


import { Console } from 'node:console';
import { isReviewerConfigFault, reviewerModelsFromDefaults, reviewerEffortsFromDefaults } from '../lib/reviewerConfig.js';
import { localReviewBridgeRequest } from '../lib/localReviewBridge.js';
import { createRunnerService } from '../lib/aiToolkit/runner.js';
import { createProviderService } from '../lib/aiToolkit/providers.js';
import { join } from 'node:path';
import { atomicWrite, PATHS } from '../lib/fileUtils.js';
import { setAIToolkit } from '../services/runner.js';
import { stopCodexAppServer } from '../services/codexAppServer.js';
import { screenLinkedContribution } from '../services/untrustedContent.js';

// Provider/runtime diagnostics belong on stderr; stdout is exactly one JSON
// response for the claim procedure's jq gate.
globalThis.console = new Console({ stdout: process.stderr, stderr: process.stderr });

// This process owns run directories only. The server imports deferred sessions
// and counts; importing usage hooks here would race its in-memory ledger.
const providers = createProviderService({ dataDir: PATHS.data });
const runStore = createRunnerService({ dataDir: PATHS.data, providerService: providers });
setAIToolkit({ services: { providers, runner: {
  ...runStore,
  async createRun(options) {
    const run = await runStore.createRun(options);
    run.metadata.usageSessionDeferred = true;
    await atomicWrite(join(run.runDir, 'metadata.json'), run.metadata);
    return run;
  },
} } }, { dataDir: PATHS.data });

// CLI flag dispatch for explicit agent reporting or active tier queries
const args = process.argv.slice(2);
const flag = args[0];

if (flag === '--active-group' || flag === '--active-tier') {
  try {
    const defaults = await getCodeReviewDefaults().catch(() => null);
    const activeGroup = pickAvailableReviewerGroups(defaults);
    process.stdout.write(`${JSON.stringify({ ok: true, activeGroup })}\n`);
    process.exit(0);
  } catch (err) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: err.message })}\n`);
    process.exit(1);
  }
}

if (flag === '--report-failure') {
  const backend = args[1];
  const reasonIdx = args.indexOf('--reason');
  const reason = reasonIdx >= 0 ? args[reasonIdx + 1] : undefined;
  const errorIdx = args.indexOf('--error');
  const error = errorIdx >= 0 ? args[errorIdx + 1] : undefined;
  try {
    const recorded = await reportReviewerFailure(backend, { reason, error });
    process.stdout.write(`${JSON.stringify({ ok: true, recorded })}\n`);
    process.exit(0);
  } catch (err) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: err.message })}\n`);
    process.exit(1);
  }
}

if (flag === '--report-success') {
  const backend = args[1];
  try {
    const recorded = await reportReviewerSuccess(backend);
    process.stdout.write(`${JSON.stringify({ ok: true, recorded })}\n`);
    process.exit(0);
  } catch (err) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: err.message })}\n`);
    process.exit(1);
  }
}

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);

try {
  const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));

  if (request.action === 'active-group' || request.action === 'active-tier') {
    const defaults = await getCodeReviewDefaults().catch(() => null);
    const activeGroup = pickAvailableReviewerGroups(defaults);
    process.stdout.write(`${JSON.stringify({ ok: true, activeGroup })}\n`);
    process.exit(0);
  }

  // A claim agent screens linked contributor content (a fork PR's diff) here
  // before reading it. Only the verdict returns; the content never echoes back.
  if (request.action === 'screen-untrusted') {
    const result = await screenLinkedContribution(request);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exit(result.ok && result.safe ? 0 : 1);
  }

  // An agent that picked its own GitHub issue has it checked here before it claims. Only the verdict returns.
  if (request.action === 'screen-issue') {
    const [{ assertOthersIssueClear }, { readAllowedUpstreamFindings }, { execGh }] = await Promise.all([
      import('../services/issueScreening.js'), import('../services/apps.js'), import('../services/github/ghCli.js'),
    ]);
    const held = await assertOthersIssueClear({
      tracker: 'github', host: request.host, fullName: request.repo, issueNumber: request.number,
      account: request.account, author: request.author, run: args => execGh(args, undefined, { cwd: process.cwd() }),
      readAllowed: readAllowedUpstreamFindings,
    }).then(() => null, error => error);
    process.stdout.write(`${JSON.stringify(held ? { ok: false, code: held.code || 'screen-failed' } : { ok: true })}\n`);
    process.exit(held ? 1 : 0);
  }

  if (request.action === 'report-failure' || request.reportFailure) {
    const backend = request.backend || request.reviewer;
    const recorded = await reportReviewerFailure(backend, {
      reason: request.reason,
      error: request.error || request.message,
    });
    process.stdout.write(`${JSON.stringify({ ok: true, recorded })}\n`);
    process.exit(0);
  }

  if (request.action === 'report-success' || request.reportSuccess) {
    const backend = request.backend || request.reviewer;
    const recorded = await reportReviewerSuccess(backend);
    process.stdout.write(`${JSON.stringify({ ok: true, recorded })}\n`);
    process.exit(0);
  }
  // Resolved follow-up pins already include defaults. An explicit task clear
  // must not re-inherit the global pins when it reaches this bridge.
  const defaults = request.inheritDefaults === false ? null : await getCodeReviewDefaults().catch(() => null);
  const model = request.model || reviewerModelsFromDefaults(defaults)[request.backend] || null;
  const effort = request.effort || reviewerEffortsFromDefaults(defaults)[request.backend] || null;
  const review = request.kind === 'claim-comments'
    ? runLocalClaimCommentReview
    : runLocalCodeReview;
  const result = await review({ ...localReviewBridgeRequest(request, process.cwd()), model, effort });
  const recordOutcome = result.ok
    ? reportReviewerSuccess(request.backend)
    : reportReviewerFailure(request.backend, result);
  await recordOutcome.catch((err) => {
    process.stderr.write(`Unable to persist reviewer health: ${err.message}\n`);
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (!result.ok) {
    // A reviewer that CAN'T be satisfied reads identically to one that merely
    // timed out, and the claim procedure answers both with `review-blocked` —
    // leaving the PR open to wait out an outage that will never end (#7660). Say
    // which it is, naming the reviewer, so the operator sees a config fault.
    process.stderr.write(isReviewerConfigFault(result.code)
      ? `Reviewer configuration fault (${result.code}) for ${request.backend}: ${result.error}\n`
      : `${result.error}\n`);
    process.exitCode = 1;
  }
} catch (err) {
  process.stdout.write(`${JSON.stringify({ ok: false, error: err.message })}\n`);
  process.stderr.write(`${err.message}\n`);
  process.exitCode = 1;
} finally {
  await stopCodexAppServer().catch((err) => {
    process.stderr.write(`Unable to stop Codex app-server: ${err.message}\n`);
  });
}
