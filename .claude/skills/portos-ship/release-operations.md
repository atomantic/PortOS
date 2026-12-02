# Historical PortOS release recovery

These checkpoints apply to release records created before publication moved to
`main`. Recover their original task, branch and policy using saved run
instructions and forge evidence. For new releases see [Versioning](../../../docs/VERSIONING.md).

## Operator reset

When an operator has decided to abandon a stale synchronization checkpoint and
start a fresh release from `main`, POST `{ "identity": "<identity>", "reason":
"<operator decision>" }` to `/api/cos/schedule/release-synchronization/operator-reset`.
The decision is immutable. This host-control action refuses while a CoS release or synchronization for the same
repository is active. The operator must also check for an external release process.
It records the operator, reason and prior blocker, retires
that checkpoint's queued continuation, and allows a new release. It does not mark
the old synchronization verified, change a tag, remove a checkout, or start a
release. Other outstanding checkpoints retain their own gates. Inspect and clean
up any abandoned candidate separately before starting the new release.
