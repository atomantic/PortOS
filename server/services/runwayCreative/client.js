/** The Creative MCP uses the user's Creative workspace, never the Dev API. */
import { ServerError } from '../../lib/errorHandler.js';
import { fetchWithTimeout } from '../../lib/fetchWithTimeout.js';
import { readResponseJson } from '../../lib/readResponseJson.js';

export const RUNWAY_CREATIVE_ORIGIN = 'https://mcp.runwayml.com';
export const RUNWAY_CREATIVE_RESOURCE = `${RUNWAY_CREATIVE_ORIGIN}/mcp`;
export const RUNWAY_CREATIVE_SCOPE = 'api:read_write';

const VERSION = '2025-03-26';
const SUPPORTED_VERSIONS = new Set([VERSION, '2025-06-18', '2025-11-25']);
const TOOLS = new Set(['whoami', 'generate_image', 'generate_video', 'get_task']);
const TIMEOUT = 30_000;

export const creativeError = (message, code = 'RUNWAY_CREATIVE_ERROR', status = 502) => new ServerError(message, { status, code });

function decodeEvent(data, id) {
  try {
    const reply = JSON.parse(data);
    return reply?.jsonrpc === '2.0' && reply.id === id ? reply : null;
  } catch {
    return null;
  }
}

async function readReply(response, id) {
  if (!response.headers.get('content-type')?.startsWith('text/event-stream')) return readResponseJson(response);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffered = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return null;
      buffered += value;
      if (buffered.length > 2 * 1024 * 1024) throw creativeError('Runway returned an oversized MCP response.');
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

/** No automatic retry: a timed-out generation request may already have charged credits. */
export async function openCreativeMcp(token, { signal } = {}) {
  let sequence = 0;
  let sessionId = null;
  let version = VERSION;
  async function message(method, params, notification = false) {
    const id = notification ? undefined : ++sequence;
    const response = await fetchWithTimeout(RUNWAY_CREATIVE_RESOURCE, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.any([AbortSignal.timeout(TIMEOUT), ...(signal ? [signal] : [])]),
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': version,
        ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    }, TIMEOUT).catch(() => { throw creativeError('Could not reach Runway Creative MCP. Check Runway before resubmitting a generation.'); });
    if (response.status === 401 || response.status === 403) throw creativeError('Reconnect your Runway Creative workspace.', 'RUNWAY_CREATIVE_RECONNECT', 409);
    if (!response.ok) throw creativeError(`Runway Creative MCP returned HTTP ${response.status}.`);
    if (notification) return null;
    const reply = await readReply(response, id).catch(() => null);
    if (reply?.id !== id || reply?.jsonrpc !== '2.0' || !reply.result || reply.error) {
      throw creativeError('Runway did not return a valid MCP result. Check Runway before resubmitting a generation.');
    }
    if (method === 'initialize') sessionId = response.headers.get('mcp-session-id');
    return reply.result;
  }
  const initialized = await message('initialize', {
    protocolVersion: VERSION, clientInfo: { name: 'PortOS', version: '1.0.0' }, capabilities: {},
  });
  version = initialized.protocolVersion;
  if (!SUPPORTED_VERSIONS.has(version) || !initialized.capabilities?.tools) throw creativeError('Runway did not negotiate a supported MCP tool connection.');
  await message('notifications/initialized', undefined, true);
  return {
    async listTools() {
      const tools = [];
      let cursor;
      for (let page = 0; page < 10; page++) {
        const result = await message('tools/list', cursor ? { cursor } : {});
        if (!Array.isArray(result.tools)) break;
        tools.push(...result.tools.filter((tool) => TOOLS.has(tool?.name)));
        cursor = result.nextCursor;
        if (!cursor) return tools;
      }
      throw creativeError('Runway did not return a complete MCP tool catalog.');
    },
    async call(name, args) {
      if (!TOOLS.has(name)) throw creativeError('Unsupported Runway Creative tool.');
      const result = await message('tools/call', { name, arguments: args });
      if (result.isError) throw creativeError('Runway rejected the request. Check your workspace and Runway task history before trying again.');
      return result;
    },
    async close() {
      if (!sessionId) return;
      const id = sessionId;
      sessionId = null;
      await fetchWithTimeout(RUNWAY_CREATIVE_RESOURCE, {
        method: 'DELETE', redirect: 'error',
        headers: { Authorization: `Bearer ${token}`, 'Mcp-Session-Id': id, 'MCP-Protocol-Version': version },
      }, 5_000).then((response) => response.body?.cancel()).catch(() => {});
    },
  };
}
