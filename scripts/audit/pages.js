#!/usr/bin/env node
/**
 * Walk every static nav page on the running install and report the ones over a threshold. Read-only: all traffic goes through the write-blocking live
 * transport, and output carries only nav paths, source route patterns, field
 * names and counts. Findings exit 0; exit 2 means the install cannot be audited.
 */
import { createRequire } from 'node:module';
import { runPagesAudit, PAGES_USAGE } from './liveAudits.js';
import { parseAuditCliArgs, renderEndpointsReport, renderPagesReport } from './pageAuditCore.js';

let options;
try { options = parseAuditCliArgs(process.argv.slice(2)); } catch (error) {
  console.error(`❌ audit pages: ${error.message}\n${PAGES_USAGE}`);
  process.exit(1);
}
if (options.help) console.log(PAGES_USAGE);
else {
  const { chromium } = createRequire(new URL('../../server/package.json', import.meta.url))('playwright-core');
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const report = await runPagesAudit({ options, chromium, signal: abort.signal });
  process.removeListener('SIGINT', stop);
  process.removeListener('SIGTERM', stop);
  if (report.unverified) {
    console.error(`❌ Live audit not run (${report.unverified}). ${report.nextStep}`);
    process.exitCode = 2;
  } else if (options.json) console.log(JSON.stringify(report, null, 2));
  else console.log(report.endpointAudit ? `${renderPagesReport(report)}\n\n${renderEndpointsReport(report.endpointAudit)}` : renderPagesReport(report));
}
