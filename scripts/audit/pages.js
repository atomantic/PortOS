#!/usr/bin/env node
/**
 * Walk every static nav page on the running install and report the ones over a
 * threshold (settle time, requests, bytes, slow or large endpoints, duplicate
 * requests, errors, element count, sideways overflow, unnamed controls).
 * Read-only: all traffic goes through the write-blocking live transport, and the
 * output carries only nav paths, source route patterns and counts. Findings exit 0.
 */
import { createRequire } from 'node:module';
import { NAV_COMMANDS } from '../../server/lib/navManifest.js';
import { isDirectlyInvoked } from '../lib/directInvocation.js';
import { openLiveSession, nextStepFor } from '../perf/liveBrowserSession.js';
import { walkPages } from '../perf/livePageVisit.js';
import { buildPagesReport, parseAuditCliArgs, planPages, renderPagesReport } from './pageAuditCore.js';

const USAGE = 'Usage: npm run audit:pages -- [--width 1280|390] [--only <regex over nav paths>] [--json]';

/** Run the walk; returns the report, or `{ unverified, nextStep }` when the install cannot be audited. */
export async function runPagesAudit({ options, chromium, env = process.env, signal, commands = NAV_COMMANDS, request }) {
  const { pages, skipped } = planPages(commands, { only: options.only });
  const session = await openLiveSession({ env, chromium, ...(request && { request }) });
  if (session.unverified) return { unverified: session.unverified, nextStep: nextStepFor(session.unverified) };
  const { browser, origin, token } = session;
  const visited = [];
  try {
    const walked = await walkPages({ browser, origin, token, pages, width: options.width, signal, request, onPage: page => visited.push(page) });
    if (walked.unverified) return { unverified: walked.unverified, nextStep: nextStepFor(walked.unverified) };
    return buildPagesReport({ width: options.width, planned: pages, skipped, visited, blocked: walked.blocked, interrupted: Boolean(signal?.aborted) });
  } finally {
    await browser.close().catch(() => {});
  }
}

if (isDirectlyInvoked(import.meta.url)) {
  let options;
  try { options = parseAuditCliArgs(process.argv.slice(2)); } catch (error) {
    console.error(`❌ ${error.message}\n${USAGE}`);
    process.exit(1);
  }
  if (options.help) {
    console.log(USAGE);
  } else {
    const { chromium } = createRequire(new URL('../../server/package.json', import.meta.url))('playwright-core');
    const abort = new AbortController();
    const stop = () => abort.abort();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    const report = await runPagesAudit({ options, chromium, signal: abort.signal });
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    if (report.unverified) {
      console.error(`❌ Live page audit not run (${report.unverified}). ${report.nextStep}`);
      process.exitCode = 2;
    } else console.log(options.json ? JSON.stringify(report, null, 2) : renderPagesReport(report));
  }
}
