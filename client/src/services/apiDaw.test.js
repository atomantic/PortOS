// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { request } from './apiCore.js';
import * as api from './apiDaw.js';

vi.mock('./apiCore.js', () => ({ request: vi.fn() }));

it('maps session, import and bounce operations to the DAW routes and encodes IDs', () => {
  const options = { silent: true };
  const body = { example: true };
  api.listDawSessions(options);
  api.getDawSession('a/b', options);
  api.createDawSession(body, options);
  api.patchDawSession('a/b', body, options);
  api.applyDawEdits('a/b', body, options);
  api.deleteDawSession('a/b', options);
  api.importDawTrack('a/b', body, options);
  api.bounceDawSession('a/b', body, options);
  api.cancelDawBounce('job/1', options);
  const write = (method) => ({ ...options, method, body: JSON.stringify(body) });
  expect(request.mock.calls).toEqual([
    ['/daw/sessions', options], ['/daw/sessions/a%2Fb', options],
    ['/daw/sessions', write('POST')], ['/daw/sessions/a%2Fb', write('PATCH')],
    ['/daw/sessions/a%2Fb/edits', write('POST')],
    ['/daw/sessions/a%2Fb', { ...options, method: 'DELETE' }],
    ['/daw/sessions/a%2Fb/import-track', write('POST')], ['/daw/sessions/a%2Fb/bounce', write('POST')],
    ['/daw/bounces/job%2F1/cancel', { ...options, method: 'POST' }],
  ]);
  expect(api.dawBounceEventsUrl('job/1')).toBe('/api/daw/bounces/job%2F1/events');
});
