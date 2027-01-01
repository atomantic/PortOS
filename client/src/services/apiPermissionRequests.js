/** API client for permission requests raised by live agents, and the operator's answer to one. */

import { request } from './apiCore.js';

export const getPermissionRequests = (options = {}) => request('/cos/permission-requests', options);
// The fingerprint ties the answer to the exact request that was shown.
export const decidePermissionRequest = ({ id, fingerprint }, decision, options = {}) => request(`/cos/permission-requests/${encodeURIComponent(id)}/decision`, {
  method: 'POST',
  body: JSON.stringify({ decision, fingerprint }),
  ...options,
});
