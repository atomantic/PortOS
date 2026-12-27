/** User-configured extra Splash instances. Models and settings are data, never argv fragments. */
import { z } from './index.js';
import { PORTS } from '../ports.js';
import { isSplashCacheDiskGib, isSplashContextWindow, isSplashSlotModelId } from '../splashRuntime.js';

const reserved = new Set(Object.values(PORTS).filter(Number.isInteger));
export const splashSlotPortSchema = z.number().int().min(1024).max(65535)
  .refine(port => !reserved.has(port) && !(port >= 5553 && port <= 5569), 'Choose a port not reserved by PortOS');
export const splashSlotSchema = z.strictObject({
  port: splashSlotPortSchema,
  name: z.string().trim().min(1).max(80),
  model: z.string().refine(isSplashSlotModelId),
  contextWindow: z.number().refine(isSplashContextWindow),
  maxMemoryGib: z.number().int().min(8),
  cacheDiskGib: z.union([z.literal('auto'), z.number()]).refine(isSplashCacheDiskGib),
});
export const splashSlotSaveSchema = z.strictObject({
  ...splashSlotSchema.shape,
  previousPort: splashSlotPortSchema.optional(),
});
export const splashSlotsSchema = z.array(splashSlotSchema)
  .refine(slots => new Set(slots.map(slot => slot.port)).size === slots.length, 'Splash slot ports must be unique');

export const splashSlotParamsSchema = z.strictObject({ port: z.coerce.number().pipe(splashSlotPortSchema) });
export const splashSlotActionSchema = z.strictObject({ action: z.enum(['prepare', 'start', 'stop']) });
