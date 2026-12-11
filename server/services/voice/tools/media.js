// Queue a voice-requested gallery image and report the actual terminal file.
import { CLOUD_IMAGE_GEN_MODES, IMAGE_GEN_MODE, IMAGE_GEN_MODES } from '../../../lib/generationModes.js';
import { getSettings } from '../../settings.js';

// Imagery verbs that should surface image_generate. Tight-ish: avoids
// common false positives like "imagine if" or "show me a picture of the
// page" by anchoring on creation verbs paired with visual nouns.
export const MEDIA_INTENT_RE = /\b(?:generate|render|create|draw|sketch|paint|illustrate|make|design|produce)\b[^.!?\n]{0,30}\b(?:image|picture|photo|illustration|art(?:work)?|render|drawing|sketch|portrait|wallpaper|scene|asset|graphic|logo|icon)\b|\bimagegen\b/i;

export const MEDIA_TOOLS = [
  {
    name: 'image_generate',
    // Same authority as POST /api/image-gen/generate (#9667): Codex, Grok and
    // Agy keep host tools, and "auto" can resolve to one of them.
    hostControl: true,
    description:
      'Generate an image from a text prompt and save it to the user\'s gallery. Defaults to the user\'s saved Image Gen backend. Pass `provider` to override per-call: "local", "external", "codex", "grok", "agy", or the metered (paid per image) "fal". Cloud providers must be enabled in Settings. Returns the saved file path.',
    parameters: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'What to draw, in natural language. Be specific about subject, style, and mood.',
        },
        provider: {
          type: 'string',
          enum: ['auto', ...IMAGE_GEN_MODES],
          description: '"auto" (default) uses the user\'s saved backend. Override only when the user explicitly asks for a specific one or the task strongly favors it.',
        },
        negativePrompt: {
          type: 'string',
          description: 'Optional list of things to avoid (e.g. "watermark, low quality").',
        },
        width: { type: 'integer', description: 'Optional pixel width (64-2048).' },
        height: { type: 'integer', description: 'Optional pixel height (64-2048).' },
      },
      required: ['prompt'],
    },
    execute: async ({ prompt, provider, negativePrompt, width, height } = {}) => {
      if (typeof prompt !== 'string' || !prompt.trim()) {
        return { ok: false, summary: 'prompt is required' };
      }
      // Match the /api/image-gen/generate Zod schema (max 2000 chars).
      // Voice tool calls bypass the route entirely, so without this an
      // oversized prompt would propagate to providers and fail with a
      // less helpful error (codex CLI in particular hits OS ARG_MAX
      // limits before the model even sees the prompt).
      if (prompt.length > 2000) {
        return { ok: false, summary: 'prompt must be 2000 characters or fewer' };
      }
      const requestedMode = (provider && provider !== 'auto') ? provider : undefined;
      // Cloud-CLI providers (codex/grok) are gated separately — each costs
      // against the user's plan, and not every plan exposes the image tool.
      // The dispatcher would also reject this, but catching it here lets us
      // return a friendlier summary to the voice agent / palette. The
      // settings key equals the mode string for both.
      if (CLOUD_IMAGE_GEN_MODES.includes(requestedMode)) {
        const s = await getSettings();
        if (!s?.imageGen?.[requestedMode]?.enabled) {
          const label = requestedMode === IMAGE_GEN_MODE.CODEX
            ? 'Codex'
            : requestedMode === IMAGE_GEN_MODE.GROK ? 'Grok'
              : requestedMode === IMAGE_GEN_MODE.FAL ? 'fal.ai' : 'Agy';
          return { ok: false, summary: `${label} Imagegen is disabled — enable it in Media Gen Settings first.` };
        }
      }
      // LLMs/tool callers often hand back numeric args as strings ("512").
      // Coerce + bounds-check before forwarding — the route's Zod schema
      // also gates these, but voice tool calls bypass the route, so an
      // unvalidated string would propagate to providers that build
      // payloads with raw width values (external SD API: "width": "512").
      const normalizeDimension = (value, name) => {
        if (value === undefined || value === null || value === '') return { ok: true, value: undefined };
        const parsed = Number(value);
        if (!Number.isInteger(parsed) || parsed < 64 || parsed > 2048) {
          return { ok: false, summary: `${name} must be an integer between 64 and 2048` };
        }
        return { ok: true, value: parsed };
      };
      const w = normalizeDimension(width, 'width');
      if (!w.ok) return w;
      const h = normalizeDimension(height, 'height');
      if (!h.ok) return h;
      try {
        const { submitObservedImage } = await import('../../imageGen/submitJob.js');
        const { body, completion } = await submitObservedImage({
          prompt: prompt.trim(),
          negativePrompt: negativePrompt?.trim() || undefined,
          width: w.value,
          height: h.value,
          mode: requestedMode,
        }, { timeoutMs: 21 * 60 * 1000 });
        const job = await completion;
        if (job.status !== 'completed') throw new Error(job.error || job.status);
        const { filename, path } = job.result;
        return { ok: true, path, filename, mode: body.mode, summary: `Generated image (${body.mode}): ${filename}` };
      } catch (err) {
        return { ok: false, summary: `Image generation failed: ${err?.message || err}` };
      }
    },
  },
];
