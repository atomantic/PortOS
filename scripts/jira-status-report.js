// Generate and save an app's Jira status report through the PortOS API.
import { DEFAULT_TIMEOUT_MS, requestApi } from './portos-api.js';
import { isDirectlyInvoked } from './lib/directInvocation.js';

async function generateSavedJiraReport(apiOrigin, appId, token) {
  if (!appId) throw new Error('A Jira report requires an app ID');

  const url = new URL('/api/jira/reports/generate', apiOrigin);
  const requestBody = JSON.stringify({ appId });
  const startedAt = Date.now();
  const { status, text } = await requestApi(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(requestBody),
      ...(token && { Authorization: `Bearer ${token}` }),
    },
    body: requestBody,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  });
  if (status < 200 || status >= 300) {
    throw new Error(`Jira report POST failed (HTTP ${status})${text.trim() ? `: ${text.trim().replace(/\s+/g, ' ')}` : ''}`);
  }

  let report;
  try {
    report = JSON.parse(text);
  } catch {
    throw new Error('Missing Jira report receipt: response did not contain valid JSON');
  }
  if (report?.appId !== appId) {
    throw new Error('Missing Jira report receipt: response appId did not match the requested app');
  }
  const generatedAt = typeof report.generatedAt === 'string' ? Date.parse(report.generatedAt) : NaN;
  if (!Number.isFinite(generatedAt) || generatedAt < startedAt || generatedAt > Date.now()) {
    throw new Error('Missing Jira report receipt: generatedAt was invalid or outside this request');
  }
  return { appId, generatedAt: report.generatedAt };
}

if (isDirectlyInvoked(import.meta.url)) {
  const [apiOrigin, appId] = process.argv.slice(2);
  generateSavedJiraReport(apiOrigin, appId, process.env.PORTOS_API_TOKEN)
    .then((receipt) => console.log(JSON.stringify(receipt)))
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
