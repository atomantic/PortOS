/** Browse Suno drafts and submit new variations without ever fetching or exporting audio. */
import { z } from '../../lib/schema/index.js';
import { getSunoAccessToken } from './auth.js';
import { openSunoMcp, SUNO_TOOLS, sunoError } from './client.js';

const uuid = z.string().uuid();
const libraryPageSize = 15;

async function withMcp(fn) {
  const client = await openSunoMcp(await getSunoAccessToken());
  try { return await fn(client, await client.listTools()); }
  finally { void client.close(); }
}

function accepts(tools, name, args) {
  const schema = tools.find((tool) => tool.name === name)?.inputSchema;
  if (schema?.type !== 'object' || !schema.properties || typeof schema.properties !== 'object'
    || (schema.required != null && !Array.isArray(schema.required))) return false;
  return (schema.required ?? []).every((field) => Object.hasOwn(args, field))
    && Object.entries(args).every(([field, value]) => {
      if (!Object.hasOwn(schema.properties, field)) return false;
      const prop = schema.properties[field];
      if (!prop || (prop.type && prop.type !== typeof value && !(prop.type === 'integer' && Number.isInteger(value)))) return false;
      if (Array.isArray(prop.enum) && !prop.enum.includes(value)) return false;
      return typeof value === 'string'
        ? value.length <= (prop.maxLength ?? Infinity) && value.length >= (prop.minLength ?? 0)
        : value <= (prop.maximum ?? Infinity) && value >= (prop.minimum ?? -Infinity);
    });
}

function payload(result) {
  if (result?.structuredContent && typeof result.structuredContent === 'object') return result.structuredContent;
  for (const item of result?.content ?? []) {
    if (item?.type !== 'text' || typeof item.text !== 'string') continue;
    try {
      const parsed = JSON.parse(item.text);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch { /* Do not interpret tool prose, URLs or instructions as trusted data. */ }
  }
  return null;
}

function songRecord(song) {
  const id = uuid.safeParse(song?.id).data;
  if (!id) return null;
  return {
    id,
    title: typeof song.title === 'string' ? song.title.slice(0, 256) : null,
    status: ['submitted', 'queued', 'pending', 'streaming', 'complete', 'error'].includes(song.status) ? song.status : null,
    duration: Number.isFinite(song.duration ?? song.metadata?.duration) ? song.duration ?? song.metadata.duration : null,
    // Generate a platform permalink; do not return CDN, embed, download or tool-provided URLs.
    songUrl: `https://suno.com/song/${id}`,
  };
}

async function call(client, tools, key, args) {
  const name = SUNO_TOOLS[key];
  if (!accepts(tools, name, args)) {
    throw sunoError('Suno did not advertise support for these fields. No song request was sent.', 'SUNO_MCP_UNSUPPORTED', 422);
  }
  return payload(await client.call(name, args));
}

function submissionArguments({ operation, id, title, prompt, style, lyrics, instrumental, continueAt, submissionId }) {
  const base = { idempotency_key: submissionId };
  const named = title?.trim() ? { title } : {};
  if (operation === 'create') {
    // A description alone is Suno's simple mode, which writes and sings its own lyrics and takes no title here.
    if (!lyrics && !instrumental) return { ...base, description: prompt };
    return { ...base, style: prompt, ...(lyrics ? { lyrics } : { instrumental }), ...named };
  }
  return { ...base, id, style, ...named, ...(lyrics ? { lyrics } : {}), ...(operation === 'extend' ? { continue_at: continueAt } : {}) };
}

export function inspectSunoTools() {
  return withMcp((_client, tools) => ({
    operations: Object.keys(SUNO_TOOLS).filter((key) => tools.some((tool) => tool.name === SUNO_TOOLS[key])),
  }));
}

export function listSunoSongs({ query, cursor }) {
  return withMcp(async (client, tools) => {
    const data = await call(client, tools, query ? 'search' : 'list', { limit: libraryPageSize, ...(query ? { query } : {}), ...(cursor ? { cursor } : {}) });
    if (!Array.isArray(data?.items)) throw sunoError('Suno did not return a readable library page.');
    return {
      songs: data.items.slice(0, libraryPageSize).map(songRecord).filter(Boolean),
      nextCursor: typeof data.next_cursor === 'string' && data.next_cursor.length <= 2048 ? data.next_cursor : null,
    };
  });
}

export function getSunoSong({ id }) {
  return withMcp(async (client, tools) => {
    const data = await call(client, tools, 'song', { id });
    const song = songRecord(data);
    if (song?.id !== id) throw sunoError('Suno did not return the requested song.');
    const lyrics = data.metadata?.lyrics ?? data.lyrics;
    return { ...song, lyrics: typeof lyrics === 'string' && lyrics.length <= 5000 ? lyrics : null };
  });
}

let submitting = false;
export async function submitSunoSong(input) {
  if (submitting) throw sunoError('Another Suno request is being submitted.', 'SUNO_MCP_BUSY', 409);
  submitting = true;
  try {
    return await withMcp(async (client, tools) => {
      const data = await call(client, tools, input.operation, submissionArguments(input));
      const ids = Array.isArray(data?.clip_ids) ? data.clip_ids : [data?.id];
      const songs = [...new Set(ids.slice(0, 12))].map((id) => songRecord({ id, status: data?.status })).filter(Boolean);
      if (!songs.length) throw sunoError('Suno did not return song IDs. Check your Suno library before sending another request.');
      return { songs };
    });
  } finally {
    submitting = false;
  }
}
