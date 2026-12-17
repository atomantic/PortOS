#!/usr/bin/env node
/**
 * Read GET endpoints on the running install four times each and report timing, size and largest fields. Read-only: all traffic goes through the write-blocking live
 * transport, and output carries only nav paths, source route patterns, field
 * names and counts. Findings exit 0; exit 2 means the install cannot be audited.
 */
import { createRequire } from 'node:module';
import { runEndpointsAudit, ENDPOINTS_USAGE } from './liveAudits.js';
import { parseAuditCliArgs, renderEndpointsReport } from './pageAuditCore.js';

let options;
try { options = parseAuditCliArgs(process.argv.slice(2), { positionals: true }); } catch (error) {
  console.error(`❌ audit endpoints: ${error.message}\n${ENDPOINTS_USAGE}`);
  process.exit(1);
}
if (options.help) console.log(ENDPOINTS_USAGE);
else {
  const { chromium } = createRequire(new URL('../../server/package.json', import.meta.url))('playwright-core');
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const report = await runEndpointsAudit({ options, chromium, signal: abort.signal });
  process.removeListener('SIGINT', stop);
  process.removeListener('SIGTERM', stop);
  if (report.unverified) {
    console.error(`❌ Live audit not run (${report.unverified}). ${report.nextStep}`);
    process.exitCode = 2;
  } else console.log(options.json ? JSON.stringify(report, null, 2) : renderEndpointsReport(report));
}
