/**
 * DataDog instances and error-search API wrappers.
 */

import { request } from './apiCore.js';

export const getDatadogInstances = (options) => request('/datadog/instances', options);
export const searchDatadogErrors = (instanceId, serviceName, environment, fromTime, options) =>
  request(`/datadog/instances/${encodeURIComponent(instanceId)}/search-errors`, {
    method: 'POST',
    body: JSON.stringify({ serviceName, environment, fromTime }),
    ...options
  });
