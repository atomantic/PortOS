/** Live PortOS Browser tab view Socket.IO contracts. */

import { ackSchema, closeSchema, openSchema, pauseSchema } from './browserLiveSchemas.js';
import { input, output, shape } from './shared.js';

const str = { type: 'string' };
const uuid = { type: 'string', format: 'uuid' };

export const BROWSER_LIVE_SOCKET_CONTRACTS = {
  'browser-live:open': input(openSchema, 'Watch one browser tab: activates it, then streams its picture to this socket only. Replaces a view this socket already has.'),
  'browser-live:ack': input(ackSchema, 'The viewer took this frame and can take another; the next frame waits for it.'),
  'browser-live:pause': input(pauseSchema, 'Stop or resume frames without closing the view.'),
  'browser-live:close': input(closeSchema, 'Close the view, also while it is still connecting.'),

  'browser-live:state': output('The view is attached, or the tab\'s address, title or visibility changed. A tab that is not visible sends no frames.', shape({
    viewId: uuid, url: str, title: str, visible: { type: 'boolean' },
  }, ['viewId', 'url', 'title', 'visible'])),
  'browser-live:frame': output('One JPEG picture of the tab, base64 encoded.', shape({
    viewId: uuid, seq: { type: 'integer', minimum: 1 }, mime: { type: 'string', enum: ['image/jpeg'] }, data: str,
  }, ['viewId', 'seq', 'mime', 'data'])),
  'browser-live:closed': output('The view ended.', shape({
    viewId: uuid, reason: { type: 'string', enum: ['closed', 'replaced', 'tab-closed', 'browser-closed', 'forbidden'] },
  }, ['viewId', 'reason'])),
  'browser-live:error': output('The view could not open or continue; `viewId` echoes the request when it was readable.', shape({
    viewId: str, code: str, error: str, message: str, details: { type: 'array', items: { type: 'object' } },
  }, ['code', 'message'])),
};
