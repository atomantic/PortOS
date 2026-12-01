/** Operator controls for machine-local media GPU quiet hours. */

import { Router } from '../lib/http/index.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { emptyQuerySchema } from '../lib/queryValidation.js';
import { emptyBodySchema } from '../lib/systemResourcesValidation.js';
import { gpuQuietHoursScheduleRequestSchema, gpuReservationRequestSchema } from '../lib/settingsValidation.js';
import { getGpuReservationState } from '../lib/gpuReservation.js';
import { validateRequest } from '../lib/validateRequest.js';
import { gpuQuietHoursTimeZone } from '../services/gpuReservation.js';
import { getSettingsWithStatus, updateSettingsWith } from '../services/settings.js';

const router = Router();
const view = (config) => ({
  schedule: config?.schedule ?? null,
  timeZone: gpuQuietHoursTimeZone,
  reservation: getGpuReservationState(config, Date.now(), gpuQuietHoursTimeZone),
});

async function update(change) {
  const settings = await updateSettingsWith((current) => ({
    ...current, gpuQuietHours: { ...current.gpuQuietHours, ...change(current.gpuQuietHours) },
  }), { actor: 'user' });
  return view(settings.gpuQuietHours);
}

router.get('/', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { settings, corrupt } = await getSettingsWithStatus();
  if (corrupt) throw new ServerError('GPU quiet hours could not be read', { status: 503, code: 'SETTINGS_UNREADABLE' });
  res.json(view(settings.gpuQuietHours));
}));

router.put('/', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { schedule } = validateRequest(gpuQuietHoursScheduleRequestSchema, req.body);
  res.json(await update(() => ({ schedule, scheduleResumedUntil: null })));
}));

router.post('/reserve', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { reservedUntil } = validateRequest(gpuReservationRequestSchema, req.body);
  if (!(Date.parse(reservedUntil) > Date.now())) {
    throw new ServerError('Choose a reservation end time in the future', { status: 400, code: 'VALIDATION_ERROR' });
  }
  res.json(await update(() => ({ reservedUntil: new Date(reservedUntil).toISOString() })));
}));

router.post('/resume', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  validateRequest(emptyBodySchema, req.body ?? {});
  res.json(await update((config) => ({
    reservedUntil: null,
    // Evaluate inside the serialized write, so a concurrent schedule edit
    // cannot apply this exception to an earlier version of the schedule.
    scheduleResumedUntil: getGpuReservationState({ schedule: config?.schedule }, Date.now(), gpuQuietHoursTimeZone).until,
  })));
}));

export default router;
