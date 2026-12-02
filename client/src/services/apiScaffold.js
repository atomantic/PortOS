/**
 * App scaffolding templates.
 */

import { request } from './apiCore.js';

// Templates & Scaffold
export const getTemplates = (options = {}) => request('/scaffold/templates', options);

export const getDirectories = (path = null, { includeFiles = false, ...options } = {}) => {
  const params = new URLSearchParams();
  if (path) params.set('path', path);
  if (includeFiles) params.set('includeFiles', 'true');
  return request(`/scaffold/directories${params.size ? `?${params}` : ''}`, options);
};

export const createFromTemplate = (data, options = {}) => request('/scaffold/templates/create', {
  method: 'POST',
  body: JSON.stringify(data),
  ...options
});
