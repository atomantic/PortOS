/**
 * Claude Code `PermissionRequest` hook: hand one structured request to PortOS and wait for its answer.
 *
 * Claude Code runs this once per request and applies the answer to that request only. Anything unexpected declines:
 * an unreachable PortOS, an unknown reply or a bad payload must never become an approval. It has no dependencies.
 */

import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const POLL_MS = 2000;
// Longer than PortOS's own live window, so PortOS decides when a request expires. Shorter than the hook timeout.
const GIVE_UP_MS = 14 * 60_000;
// A PortOS restart is survivable; a PortOS that stays away is not an approval.
const UNREACHABLE_MS = 90_000;
const MAX_FIELD_CHARS = 20_000;

function answer(decision) {
  const allow = decision?.behavior === 'allow';
  process.stdout.write(JSON.stringify({ hookSpecificOutput: {
    hookEventName: 'PermissionRequest',
    decision: allow ? { behavior: 'allow' } : { behavior: 'deny', message: decision?.message
      || 'PortOS could not record this permission request, so it was declined. Do not retry it another way. Continue work the task already allows and report this blocker.' },
  } }));
}

async function post(path, body) {
  const response = await fetch(`${process.env.PORTOS_PERMISSION_URL}/api/cos/permission-requests${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(process.env.PORTOS_API_TOKEN ? { Authorization: `Bearer ${process.env.PORTOS_API_TOKEN}` } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (response.ok) return response.json();
  // A 4xx is PortOS refusing the request; only an outage is worth waiting out.
  throw Object.assign(new Error(`PortOS answered ${response.status}`), { final: response.status < 500 });
}

async function postWithRetry(path, body) {
  const giveUpAt = Date.now() + UNREACHABLE_MS;
  for (;;) {
    try {
      return await post(path, body);
    } catch (err) {
      if (err.final || Date.now() >= giveUpAt) throw err;
      await sleep(POLL_MS);
    }
  }
}

async function main() {
  const request = JSON.parse(readFileSync(0, 'utf8'));
  const input = request.tool_input && typeof request.tool_input === 'object' ? request.tool_input : {};
  const clippedFields = [];
  const toolInput = Object.fromEntries(Object.entries(input).map(([key, value]) => {
    const text = typeof value === 'string' ? value : JSON.stringify(value) ?? '';
    if (text.length <= MAX_FIELD_CHARS) return [key, value];
    clippedFields.push(key);
    return [key, `${text.slice(0, MAX_FIELD_CHARS)}… [${text.length - MAX_FIELD_CHARS} more characters]`];
  }));
  const identity = {
    agentId: process.env.PORTOS_PERMISSION_AGENT,
    channel: process.env.PORTOS_PERMISSION_CHANNEL,
    invocationId: randomUUID(),
  };
  let reply = await postWithRetry('', {
    ...identity,
    event: request.hook_event_name,
    sessionId: request.session_id,
    ...(request.prompt_id ? { promptId: request.prompt_id } : {}),
    ...(request.cwd ? { cwd: request.cwd } : {}),
    toolName: request.tool_name,
    toolInput,
    clippedFields,
    // Over the whole input, so clipping for display cannot make two different requests look the same.
    inputHash: createHash('sha256').update(JSON.stringify(input)).digest('hex'),
  });
  const giveUpAt = Date.now() + GIVE_UP_MS;
  while (!reply.decision && Date.now() < giveUpAt) {
    await sleep(POLL_MS);
    reply = await postWithRetry(`/${encodeURIComponent(reply.id)}/poll`, identity);
  }
  answer(reply.decision);
}

main().catch(() => answer(null));
