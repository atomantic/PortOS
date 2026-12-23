/** Direct ElevenLabs account: list its voices and models, and speak one line per explicit request. Separate from Runway's credits. */
import { ServerError } from '../../../lib/errorHandler.js';
import { fetchWithTimeout } from '../../../lib/fetchWithTimeout.js';
import { assertHeaderSafeKey } from '../../../lib/headerSafeKey.js';
import { findFfmpeg } from '../../../lib/ffmpeg.js';
import { z } from '../../../lib/schema/index.js';
import { getSettings } from '../../settings.js';

const API = 'https://api.elevenlabs.io';
const VOICE_PAGES = 5;
const LIST_TIMEOUT_MS = 20_000;
const SPEAK_TIMEOUT_MS = 180_000;
// The provider's default. WAV at this rate needs a higher plan; every plan can use this format.
const OUTPUT_FORMAT = 'mp3_44100_128';

const fail = (message, status = 502, code = 'ELEVENLABS_ERROR') => new ServerError(message, { status, code });
const voicePage = z.object({
  voices: z.array(z.object({ voice_id: z.string(), name: z.string().nullish(), category: z.string().nullish() })),
  has_more: z.boolean(), next_page_token: z.string().nullish(),
});
const modelList = z.array(z.object({
  model_id: z.string(), name: z.string().nullish(), can_do_text_to_speech: z.boolean().nullish(),
  maximum_text_length_per_request: z.number().nullish(),
  model_rates: z.object({ character_cost_multiplier: z.number() }).nullish(),
}));
const subscription = z.object({ tier: z.string(), character_count: z.number(), character_limit: z.number() });

/** Settings win over the environment, as for every hosted key. */
export const resolveElevenLabsKey = (settings) => (settings?.elevenlabs?.apiKey || '').trim()
  || (process.env.ELEVENLABS_API_KEY || '').trim() || null;

/** The provider's own words, when it sent a short sentence. Response bodies are never logged or passed on whole. */
async function refusal(response) {
  const body = await response.json().catch(() => null);
  const detail = Array.isArray(body?.detail) ? body.detail[0]?.msg : body?.detail?.message ?? body?.detail;
  const reason = typeof detail === 'string' && detail.length <= 300 ? ` ${detail}` : '';
  if (response.status === 429) return fail(`ElevenLabs is limiting requests. Try again in a moment.${reason}`, 429, 'ELEVENLABS_BUSY');
  if (response.status === 401 || response.status === 403) {
    return fail(`ElevenLabs refused this request.${reason} Check the key in Settings → Credentials.`, 422, 'ELEVENLABS_REFUSED');
  }
  return fail(`ElevenLabs could not complete the request.${reason}`);
}

async function read(key, path, schema) {
  const response = await fetchWithTimeout(`${API}${path}`, { headers: { 'xi-api-key': key } }, LIST_TIMEOUT_MS)
    .catch(() => { throw fail('ElevenLabs could not be reached. Check the connection and try again.'); });
  if (!response.ok) throw await refusal(response);
  const parsed = schema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) throw fail('ElevenLabs returned an unexpected response.');
  return parsed.data;
}

async function readModels(key) {
  return (await read(key, '/v1/models', modelList)).filter((model) => model.can_do_text_to_speech).map((model) => ({
    id: model.model_id, label: model.name || model.model_id, maxText: model.maximum_text_length_per_request ?? null,
    creditsPerCharacter: model.model_rates?.character_cost_multiplier ?? null,
  }));
}

async function readVoices(key) {
  const voices = [];
  let token = null;
  for (let page = 0; page < VOICE_PAGES; page += 1) {
    const result = await read(key, `/v2/voices?page_size=100${token ? `&next_page_token=${encodeURIComponent(token)}` : ''}`, voicePage);
    voices.push(...result.voices.map((voice) => ({ id: voice.voice_id, label: voice.name || voice.voice_id, category: voice.category ?? null })));
    token = result.has_more ? result.next_page_token : null;
    if (!token) break;
  }
  return voices;
}

async function accountKey() {
  return assertHeaderSafeKey(resolveElevenLabsKey(await getSettings()), 'ElevenLabs');
}

/** What this install's account can speak with. Reads only: it spends no credits. `credits` is null when the key cannot read the plan. */
export async function readElevenLabsAccount() {
  const key = await accountKey();
  if (!key) return { connected: false, voices: [], models: [], credits: null };
  const [voices, models, plan] = await Promise.all([
    readVoices(key), readModels(key), read(key, '/v1/user/subscription', subscription).catch(() => null),
  ]);
  return { connected: true, voices, models, credits: plan ? { tier: plan.tier, remaining: Math.max(0, plan.character_limit - plan.character_count) } : null };
}

let speaking = false;

/** Speak one line and save it to the audio library as a Film take. One read runs at a time, and nothing is ever sent twice. */
export async function speakWithElevenLabs({ text, voiceId, modelId }) {
  if (speaking) throw fail('ElevenLabs is already speaking a line. Wait for it to finish.', 409, 'ELEVENLABS_BUSY');
  speaking = true;
  try {
    const key = await accountKey();
    if (!key) throw fail('Add an ElevenLabs API key in Settings → Credentials first.', 422, 'ELEVENLABS_NOT_CONFIGURED');
    const model = (await readModels(key)).find((item) => item.id === modelId);
    if (!model) throw fail('This ElevenLabs model is not available to your account. Choose another.', 422, 'ELEVENLABS_MODEL');
    if (model.maxText && text.length > model.maxText) throw fail(`${model.label} accepts up to ${model.maxText} characters. Shorten the line.`, 422, 'ELEVENLABS_TEXT');
    // The audio is decoded only after it is paid for, so check FFmpeg first: a missing install must not spend credits.
    if (!await findFfmpeg()) {
      throw fail('FFmpeg is not installed, so this read was not sent and no credits were used. Install FFmpeg in Settings → Software, then read again.', 503, 'FFMPEG_MISSING');
    }
    const lost = () => fail('ElevenLabs did not finish responding. Check your ElevenLabs history before trying again: this read may have used credits.');
    const response = await fetchWithTimeout(`${API}/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=${OUTPUT_FORMAT}`, {
      method: 'POST', headers: { 'xi-api-key': key, 'Content-Type': 'application/json' }, body: JSON.stringify({ text, model_id: modelId }),
    }, SPEAK_TIMEOUT_MS).catch(() => { throw lost(); });
    if (!response.ok) throw await refusal(response);
    const audio = Buffer.from(await response.arrayBuffer().catch(() => { throw lost(); }));
    const { importGeneratedAudio } = await import('../../pipeline/generatedAudioImport.js');
    const label = text.trim().replace(/\s+/g, ' ').slice(0, 80);
    const { filename, mediaSec } = await importGeneratedAudio(audio, { provider: 'ElevenLabs', fail,
      record: { title: label, engine: 'ElevenLabs', modelId, prompt: text } });
    console.log(`🗣️ ElevenLabs read saved: ${text.length} characters with ${modelId}`);
    return { filename, label, origin: 'generated', durationSec: mediaSec, generation: { provider: 'ElevenLabs', model: `${modelId} · ${voiceId}`, input: text } };
  } finally {
    speaking = false;
  }
}
