// Upload one consented MP4 to OpenAI for hosted video analysis and clean up its Files API object.
import { constants } from 'node:fs';
import { lstat, open, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { withCreativeLatitude } from '../../lib/creative/creativeLatitude.js';
import { ServerError } from '../../lib/errorHandler.js';
import { fetchWithTimeout } from '../../lib/fetchWithTimeout.js';
import { withoutLocationTag } from '../../lib/ffmpeg.js';
import { createSharedCopyDir, removeSharedCopyDir } from '../../lib/sharing/sharedCopies.js';
import { assertHeaderSafeKey } from '../../lib/headerSafeKey.js';
import { readPortosEnvValue } from '../../lib/portosEnv.js';
import { readBodyCapped } from '../../lib/safeUrlFetch.js';

export const OPENAI_NATIVE_VIDEO_MODEL = 'gpt-6.3-astra';
const API_BASE = 'https://api.openai.com/v1';
const FILE_EXPIRY_SECONDS = 3600;
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

const upstreamError = (message) => new ServerError(message, {
  status: 502, code: 'NATIVE_VIDEO_FAILED',
});

async function readClip(videoPath) {
  const invalidClip = () => new ServerError('Native video requires a regular gallery MP4 up to 25 MiB.', {
    status: 400, code: 'NATIVE_VIDEO_FILE_UNSUPPORTED',
  });
  if (extname(videoPath).toLowerCase() !== '.mp4') throw invalidClip();
  const before = await lstat(videoPath);
  if (!before.isFile() || before.size < 12 || before.size > MAX_UPLOAD_BYTES) throw invalidClip();

  const handle = await open(videoPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const current = await handle.stat();
    if (!current.isFile() || current.dev !== before.dev || current.ino !== before.ino || current.size !== before.size) {
      throw invalidClip();
    }
    const bytes = Buffer.alloc(current.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw invalidClip();
      offset += bytesRead;
    }
    if (bytes.toString('ascii', 4, 8) !== 'ftyp') throw invalidClip();
    return new Blob([bytes], { type: 'video/mp4' });
  } finally {
    await handle.close();
  }
}

/** The clip to upload, without the place it was filmed. Works on the validated bytes: the gallery file can change after the check. */
async function readSharedClip(videoPath, signal) {
  const clip = await readClip(videoPath);
  const dir = await createSharedCopyDir();
  try {
    const source = join(dir, 'source.mp4');
    await writeFile(source, Buffer.from(await clip.arrayBuffer()), { mode: 0o600 });
    const shared = await withoutLocationTag(source, join(dir, 'clip.mp4'), { signal });
    return shared === source ? clip : await readClip(shared);
  } finally {
    await removeSharedCopyDir(dir);
  }
}

async function openAiJson(endpoint, options, timeoutMs) {
  const response = await fetchWithTimeout(API_BASE + endpoint, { ...options, redirect: 'error' }, timeoutMs);
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw upstreamError(`OpenAI rejected the native video request (HTTP ${response.status}).`);
  }
  // A hosted read can return frame and audio data alongside the assistant text.
  const data = await readBodyCapped(response, MAX_RESPONSE_BYTES);
  if (!data) throw upstreamError('OpenAI returned more data than the native video pilot can process.');
  return JSON.parse(data.toString('utf8'));
}

function readAnalysis(response) {
  const output = response?.output;
  if (response?.status !== 'completed' || !Array.isArray(output)) {
    throw upstreamError('OpenAI did not complete the native video analysis.');
  }
  const read = output.some((item) => item?.type === 'video_read_call_output' && item.execution === 'server'
    && item.status === 'completed' && Array.isArray(item.output?.frames) && item.output.frames.length > 0);
  if (!read) throw upstreamError('OpenAI did not return a successful hosted video frame read.');
  return output.flatMap(item => item?.type === 'message' && item.role === 'assistant' && Array.isArray(item.content)
    ? item.content.filter(part => part?.type === 'output_text' && typeof part.text === 'string').map(part => part.text)
    : []).join('\n');
}

async function uploadClip(form, headers) {
  try {
    // Once upload starts, let it return its ID even if the browser disconnects.
    // Losing that ID prevents immediate deletion. The expiry also covers lost responses.
    const file = await openAiJson('/files', { method: 'POST', headers, body: form }, 60_000);
    if (typeof file?.id !== 'string' || !/^file-[\w-]+$/.test(file.id)) throw new Error('Missing file ID');
    return file.id;
  } catch (error) {
    const detail = error instanceof ServerError ? ` ${error.message}` : '';
    console.warn('⚠️ Native video upload returned no Files API object ID. Cleanup could not be confirmed.');
    throw upstreamError(`OpenAI upload returned no file ID. Cleanup could not be confirmed. The upload requested a one-hour expiry.${detail}`);
  }
}

async function deleteClip(fileId, headers) {
  try {
    const deletion = await openAiJson(`/files/${fileId}`, { method: 'DELETE', headers }, 15_000);
    if (deletion?.id === fileId && deletion.deleted === true) return;
  } catch {
    // Keep provider error payloads and file identifiers out of logs and UI.
  }
  console.warn('⚠️ OpenAI Files API deletion could not be confirmed for a native video upload.');
  throw new ServerError('OpenAI Files API deletion could not be confirmed. The upload requested a one-hour expiry.', {
    status: 502, code: 'NATIVE_VIDEO_CLEANUP_FAILED',
  });
}

export async function runOpenAiNativeVideo({ videoPath, prompt, signal }) {
  signal?.throwIfAborted();
  const apiKey = (process.env.OPENAI_API_KEY ?? readPortosEnvValue('OPENAI_API_KEY'))?.trim();
  if (!apiKey) {
    throw new ServerError('Set OPENAI_API_KEY in the PortOS install’s .env to use native video analysis.', {
      status: 400, code: 'NATIVE_VIDEO_KEY_REQUIRED',
    });
  }
  const headers = { Authorization: `Bearer ${assertHeaderSafeKey(apiKey, 'OpenAI')}` };
  const form = new FormData();
  form.append('purpose', 'user_data');
  form.append('expires_after[anchor]', 'created_at');
  form.append('expires_after[seconds]', String(FILE_EXPIRY_SECONDS));
  form.append('file', await readSharedClip(videoPath, signal), 'clip.mp4');
  signal?.throwIfAborted();
  const fileId = await uploadClip(form, headers);

  try {
    signal?.throwIfAborted();
    const response = await openAiJson('/responses', {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, signal,
      body: JSON.stringify({
        model: OPENAI_NATIVE_VIDEO_MODEL,
        store: false,
        background: false,
        max_output_tokens: 4096,
        max_tool_calls: 8,
        tools: [{ type: 'video_read', execution: 'server' }],
        input: [{
          role: 'user',
          content: [
            { type: 'input_video_reference', execution: 'server', file_id: fileId },
            { type: 'input_text', text: withCreativeLatitude(prompt) },
          ],
        }],
      }),
    }, 180_000);
    signal?.throwIfAborted();
    return readAnalysis(response);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof ServerError) throw error;
    throw upstreamError('OpenAI native video analysis could not be retrieved.');
  } finally {
    await deleteClip(fileId, headers);
  }
}
