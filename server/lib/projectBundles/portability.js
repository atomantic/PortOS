/** Explicit limits of the native project formats, stored with each new bundle. */
import { z } from '../schema/index.js';

export const portabilitySchema = z.strictObject({ status: z.literal('limited'), limitations: z.array(z.strictObject({
  code: z.string().regex(/^[a-z_]{1,80}$/), message: z.string().min(1).max(500),
})).min(1).max(20) });

export const filmPortability = () => ({ status: 'limited', limitations: [
  { code: 'voice_assets', message: 'Voice models and recordings are not included. Voice bindings are unverified on the destination.' },
  { code: 'external_links', message: 'External project links, live-mode settings and pending generation requests are retained as source metadata, not activated.' },
  { code: 'unverified_dependencies', message: 'Only supported referenced media and Catalog media are included; other external dependencies require separate review.' },
] });

export const dawPortability = () => ({ status: 'limited', limitations: [
  { code: 'unattributed_bounces', message: 'Historical bounces without a session association cannot be attributed and are not included.' },
  { code: 'external_artwork', message: 'External artist portraits and album covers are unsupported and cause export to be refused.' },
] });
