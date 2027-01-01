/** Refuse research work while the Web research feature is off. */
import { ServerError } from '../../lib/errorHandler.js';
import { isInstanceFeatureEnabled } from '../instanceFeatures.js';

export async function assertResearchEnabled() {
  if (!await isInstanceFeatureEnabled('brain-research')) {
    throw new ServerError('Web research is turned off. Turn it on in Settings > Features.', { status: 409, code: 'RESEARCH_FEATURE_OFF' });
  }
}
