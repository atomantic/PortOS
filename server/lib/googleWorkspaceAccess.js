/** Keeps Gmail and Calendar REST credentials and cached content out of first-party AI paths. */
import { ServerError } from './errorHandler.js';

// REST credentials and their cached content belong to the operator's mail and
// calendar client. A local model or a human pressing an AI button is still a
// model-driven consumer; the REST/cache path is not an agent connector.
export const GOOGLE_WORKSPACE_MODEL_NOTICE = 'Google Workspace AI access requires a separate Google-approved connector. Open Gmail or Calendar to use the regular integration.';
export const GOOGLE_WORKSPACE_MODEL_CODE = 'GOOGLE_WORKSPACE_AI_CONNECTOR_REQUIRED';
export const isGoogleWorkspaceSource = (source) => source === 'gmail' || source === 'google-calendar';
export function requireNonGoogleWorkspaceSource(...sources) {
  if (sources.some(isGoogleWorkspaceSource)) {
    throw new ServerError(GOOGLE_WORKSPACE_MODEL_NOTICE, { status: 422, code: GOOGLE_WORKSPACE_MODEL_CODE });
  }
}
