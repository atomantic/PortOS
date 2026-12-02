/**
 * Read selectable inventory, and the PortOS composites built from shipped and researched model evidence.
 */

import { request } from './apiCore.js';
export const getModelComparison = (anchor, options) => {
  const query = new URLSearchParams({ view: 'summary' });
  if (anchor) query.set('anchor', anchor);
  return request(`/providers/comparison?${query}`, options);
};
