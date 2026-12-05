/**
 * Owner provisioning of managed untrusted-content `mu1_` app credentials (docs/MANAGED_UNTRUSTED_API.md).
 */

import { request } from './apiCore.js';

export const getManagedUntrustedCredentials = (options) => request('/managed-untrusted-admin', options);

// The response carries the plaintext `credential` once; never persist or log it.
export const issueManagedUntrustedCredential = (appId, body, options) =>
  request(`/managed-untrusted-admin/${encodeURIComponent(appId)}/credential`, { method: 'POST', body: JSON.stringify(body), ...options });

export const revokeManagedUntrustedCredential = (appId, options) =>
  request(`/managed-untrusted-admin/${encodeURIComponent(appId)}/credential`, { method: 'DELETE', ...options });
