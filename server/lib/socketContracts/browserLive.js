/** Live PortOS Browser tab view Socket.IO contracts. */

import {
  ackSchema, closeSchema, inputSchema, navigateTabSchema, openSchema, pauseSchema, releaseControlSchema, takeControlSchema,
} from './browserLiveSchemas.js';
import { input, output, shape } from './shared.js';

const str = { type: 'string' };
const uuid = { type: 'string', format: 'uuid' };
const number = { type: 'number' };

export const BROWSER_LIVE_SOCKET_CONTRACTS = {
  'browser-live:open': input(openSchema, 'Watch one browser tab: activates it, then streams its picture to this socket only. Replaces a view this socket already has.'),
  'browser-live:ack': input(ackSchema, 'The viewer took this frame and can take another; the next frame waits for it.'),
  'browser-live:pause': input(pauseSchema, 'Stop or resume frames without closing the view.'),
  'browser-live:close': input(closeSchema, 'Close the view, also while it is still connecting.'),
  'browser-live:take-control': input(takeControlSchema, 'Start to control the tab. One viewer controls a tab at a time; `takeover` takes it from another one. Answered by `browser-live:control`.'),
  'browser-live:release-control': input(releaseControlSchema, 'Stop controlling the tab and let go of every held button and key.'),
  'browser-live:input': input(inputSchema, 'Mouse, key and text events for the tab, in order. Needs the current `controlId`. Send the next batch after `browser-live:input-done`; a second batch before it ends control.'),
  'browser-live:navigate': input(navigateTabSchema, 'Go back, forward, reload, or open `url` in the tab. Needs the current `controlId`. Lets go of held buttons and keys first, and input is dropped until `browser-live:navigated`.'),

  'browser-live:state': output('The view is attached, or the tab\'s address, title or visibility changed. A tab that is not visible sends no frames.', shape({
    viewId: uuid, url: str, title: str, visible: { type: 'boolean' },
  }, ['viewId', 'url', 'title', 'visible'])),
  'browser-live:frame': output('One JPEG picture of the tab, base64 encoded. `page` is the size of what it shows and the height of browser chrome above the page; input points use its units.', shape({
    viewId: uuid, seq: { type: 'integer', minimum: 1 }, mime: { type: 'string', enum: ['image/jpeg'] }, data: str,
    page: shape({ width: number, height: number, top: number }, ['width', 'height', 'top']),
  }, ['viewId', 'seq', 'mime', 'data', 'page'])),
  'browser-live:control': output('Who controls the tab now, sent when it changes, when a view attaches and when input was refused. `controlId` is set for the holder only. `ended` tells why this view lost control. `takeSeq` echoes the `browser-live:take-control` generation when reporting that request\'s definitive outcome.', shape({
    viewId: uuid, holder: { type: 'string', enum: ['none', 'you', 'other'] }, controlId: { anyOf: [uuid, { type: 'null' }] },
    ended: { anyOf: [{ type: 'string', enum: ['released', 'taken-over', 'failed'] }, { type: 'null' }] },
    takeSeq: { type: 'integer', minimum: 1 },
  }, ['viewId', 'holder', 'controlId', 'ended'])),
  'browser-live:input-done': output('The tab took this batch. `answered` is false when the page did not react in time, so its later presses were dropped.', shape({
    viewId: uuid, controlId: uuid, seq: { type: 'integer', minimum: 1 }, answered: { type: 'boolean' },
  }, ['viewId', 'controlId', 'seq', 'answered'])),
  'browser-live:navigated': output('The navigation ended; `code` tells why it did not happen.', shape({
    viewId: uuid, controlId: uuid, code: { anyOf: [{ type: 'string', enum: ['NO_HISTORY', 'UNSAFE_URL', 'NAVIGATION_FAILED'] }, { type: 'null' }] },
  }, ['viewId', 'controlId', 'code'])),
  'browser-live:closed': output('The view ended.', shape({
    viewId: uuid, reason: { type: 'string', enum: ['closed', 'replaced', 'tab-closed', 'browser-closed', 'forbidden'] },
  }, ['viewId', 'reason'])),
  'browser-live:error': output('The view could not open or continue; `viewId` echoes the request when it was readable.', shape({
    viewId: str, code: str, error: str, message: str, details: { type: 'array', items: { type: 'object' } },
  }, ['code', 'message'])),
};
