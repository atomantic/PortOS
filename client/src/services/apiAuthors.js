/**
 * Author personas (name, writing style, bio, headshot description/style).
 */

import { request } from './apiCore.js';

// ---- Author personas ----
// Reusable author/byline personas: name, writing style, bio, plus a physical
// description + headshot style used to generate a book-cover author headshot.
// `options` lets a caller suppress request()'s auto-toast with `{ silent: true }`.
export const listAuthors = (options = {}) => request('/authors', options);
export const createAuthor = (data, requestOptions = {}) => request('/authors', {
  method: 'POST',
  body: JSON.stringify(data),
  ...requestOptions,
});
export const updateAuthor = (id, patch, requestOptions = {}) => request(`/authors/${encodeURIComponent(id)}`, {
  method: 'PATCH',
  body: JSON.stringify(patch),
  ...requestOptions,
});
export const deleteAuthor = (id, requestOptions = {}) => request(`/authors/${encodeURIComponent(id)}`, {
  method: 'DELETE',
  ...requestOptions,
});
