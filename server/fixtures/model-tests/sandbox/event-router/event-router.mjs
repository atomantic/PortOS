import { routeKey } from './route-key.mjs';

export function dispatch(subscriptions, event) {
  return (subscriptions[routeKey(event.topic)] ?? []).map((recipient) => ({
    recipient,
    payload: event.payload,
  }));
}
