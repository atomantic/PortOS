import assert from 'node:assert/strict';
import test from 'node:test';
import { dispatch } from './event-router.mjs';
import { routeKey } from './route-key.mjs';

test('normalizes surrounding whitespace and capitalization', () => {
  assert.equal(routeKey('  Orders.Created '), 'orders.created');
});

test('delivers to exact subscribers before wildcard subscribers, with one delivery per recipient', () => {
  const subscriptions = { 'orders.created': ['primary', 'audit', 'primary'], '*': ['audit', 'archive'] };
  const payload = { id: 'order-7' };
  assert.deepEqual(dispatch(subscriptions, { topic: ' Orders.Created ', payload }), [
    { recipient: 'primary', payload }, { recipient: 'audit', payload }, { recipient: 'archive', payload },
  ]);
});

test('delivers unknown topics to the wildcard and handles prototype names', () => {
  const subscriptions = { '*': ['archive'] };
  assert.deepEqual(dispatch(subscriptions, { topic: 'missing', payload: 7 }), [{ recipient: 'archive', payload: 7 }]);
  assert.deepEqual(dispatch({}, { topic: 'constructor', payload: null }), []);
});
