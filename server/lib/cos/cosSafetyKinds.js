/**
 * CoS task safety kinds an operator can hold for approval, and the ones held by default.
 *
 * The default set is acting in public as the user (ETHOS §4): `content` is a
 * public post, `outbound-message` an email or message from the user's account,
 * `publish` public media publication. `federation` and `external-pr` classify
 * and stay selectable, and are not held unless the operator turns them on.
 */

export const OUTWARD_SAFETY_KINDS = Object.freeze(['content', 'outbound-message', 'publish', 'federation', 'external-pr']);

export const DEFAULT_ALWAYS_APPROVE_KINDS = Object.freeze(['content', 'outbound-message', 'publish']);
