/** Open a fixed-endpoint MCP session with a caller-owned tool allowlist and no automatic retries. */
import { fetchWithTimeout } from './fetchWithTimeout.js';
import { readResponseJson } from './readResponseJson.js';

const VERSION = '2025-03-26';
const SUPPORTED_VERSIONS = new Set([VERSION, '2025-06-18', '2025-11-25']);
const TIMEOUT = 30_000;

function decodeEvent(data, id) {
  try {
    const reply = JSON.parse(data);
    return reply?.jsonrpc === '2.0' && reply.id === id ? reply : null;
  } catch {
    return null;
  }
}

async function readReply(response, id, error) {
  if (!response.headers.get('content-type')?.startsWith('text/event-stream')) return readResponseJson(response);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffered = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return null;
      buffered += value;
      if (buffered.length > 2 * 1024 * 1024) throw error('The MCP server returned an oversized response.');
      const events = buffered.split(/\r?\n\r?\n/);
      buffered = events.pop();
      for (const event of events) {
        const data = event.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
        const reply = decodeEvent(data, id);
        if (reply) return reply;
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

/**
 * No automatic retries: an unacknowledged tool call may have consumed credits.
 * `explain(text, reply)` may add the provider's own reason to a refusal; `reply` is untrusted.
 */
export async function openStreamableMcp({ resource, token, allowedTools, error, label, reconnectCode, signal, timeoutMs = TIMEOUT, explain = (text) => text }) {
  let sequence = 0;
  let sessionId = null;
  let version = VERSION;
  async function message(method, params, notification = false) {
    const id = notification ? undefined : ++sequence;
    const response = await fetchWithTimeout(resource, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': version,
        ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    }, timeoutMs).catch(() => { throw error(`Could not reach ${label}. Check the provider before resubmitting a generation.`); });
    // `refused` marks an answer the server definitely did not act on; anything else may have been billed.
    if (response.status === 401 || response.status === 403) throw Object.assign(error(`Reconnect ${label}.`, reconnectCode, 409), { refused: true });
    if (!response.ok) throw Object.assign(error(`${label} returned HTTP ${response.status}.`), { refused: response.status < 500 && response.status !== 408 });
    if (notification) return null;
    const reply = await readReply(response, id, error).catch(() => null);
    if (reply?.id !== id || reply?.jsonrpc !== '2.0' || !reply.result || reply.error) {
      throw error(explain(`${label} did not return a valid result. Check the provider before resubmitting a generation.`, reply?.error));
    }
    if (method === 'initialize') sessionId = response.headers.get('mcp-session-id');
    return reply.result;
  }
  const initialized = await message('initialize', {
    protocolVersion: VERSION, clientInfo: { name: 'PortOS', version: '1.0.0' }, capabilities: {},
  });
  version = initialized.protocolVersion;
  if (!SUPPORTED_VERSIONS.has(version) || !initialized.capabilities?.tools) throw error(`${label} did not negotiate a supported MCP tool connection.`);
  await message('notifications/initialized', undefined, true);
  return {
    async listTools() {
      const tools = [];
      let cursor;
      for (let page = 0; page < 10; page++) {
        const result = await message('tools/list', cursor ? { cursor } : {});
        if (!Array.isArray(result.tools)) break;
        tools.push(...result.tools.filter((tool) => allowedTools.has(tool?.name)));
        cursor = result.nextCursor;
        if (!cursor) return tools;
      }
      throw error(`${label} did not return a complete tool catalog.`);
    },
    async call(name, args) {
      if (!allowedTools.has(name)) throw error(`Unsupported ${label} tool.`);
      const result = await message('tools/call', { name, arguments: args });
      if (result.isError) throw Object.assign(error(explain(`${label} rejected the request. Check the provider before trying again.`, result)), { refused: true });
      return result;
    },
    async close() {
      if (!sessionId) return;
      const id = sessionId;
      sessionId = null;
      await fetchWithTimeout(resource, {
        method: 'DELETE', redirect: 'error',
        headers: { Authorization: `Bearer ${token}`, 'Mcp-Session-Id': id, 'MCP-Protocol-Version': version },
      }, 5_000).then((response) => response.body?.cancel()).catch(() => {});
    },
  };
}
