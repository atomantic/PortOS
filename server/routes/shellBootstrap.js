import { Router } from '../lib/http/index.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { getBuildIdentity } from '../lib/buildIdentity.js';
import { getAIToolkitInstance } from '../lib/aiToolkitState.js';
import { requestHasHostControl } from '../lib/requestOrigin.js';
import { getPasswordRiskStatus } from '../services/auth.js';
import { getShellSetupStatus } from '../services/capabilitiesSnapshot.js';
import { getInstanceFeatures } from '../services/instanceFeatures.js';
import { getSelf } from '../services/instanceIdentity.js';
import { readinessProjection } from '../services/maintenanceControl.js';
import { getSettings } from '../services/settings.js';
import { getShellUpdateStatus } from '../services/updateChecker.js';
import { getVoiceConfig } from '../services/voice/config.js';
import { projectVoiceClientConfig } from '../lib/voice/clientConfig.js';

const router = Router();

const reads = {
  settings: async () => {
    const { theme, themeMode, themeEffects, timezone, instanceAppIcon } = await getSettings();
    return { theme, themeMode, themeEffects, timezone, instanceAppIcon };
  },
  selfInstance: async () => ({ name: (await getSelf())?.name }),
  voiceConfig: async () => projectVoiceClientConfig(await getVoiceConfig()),
  maintenance: readinessProjection,
  passwordRisk: getPasswordRiskStatus,
  updateStatus: getShellUpdateStatus,
  setup: getShellSetupStatus,
  activeProvider: async () => {
    const active = await getAIToolkitInstance()?.services?.providers?.getActiveProvider();
    if (!active?.id) return undefined;
    return {
      id: active.id,
      name: active.name,
      defaultModel: active.defaultModel,
      effort: active.effort,
    };
  },
  build: getBuildIdentity,
};

// `setup` (Eidoverse host probe, repo URL, the operator's GitHub owner) is
// attached only for a caller with host control (#24422).
const readsFor = (req) => ({
  ...reads,
  features: () => getInstanceFeatures({ includeSetup: requestHasHostControl(req) }),
});

// A failed slice is absent so its owner can recover independently through
// the existing endpoint. In particular, absent password posture is unknown.
router.get('/bootstrap', asyncHandler(async (req, res) => {
  const entries = await Promise.all(Object.entries(readsFor(req)).map(async ([key, read]) => {
    const value = await Promise.resolve().then(() => read()).catch(() => undefined);
    return [key, value];
  }));
  res.set('Cache-Control', 'private, no-store').json(Object.fromEntries(entries));
}));

export default router;
