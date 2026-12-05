# Little Snitch review for Grok updates

On macOS with Little Snitch installed, set `PORTOS_LITTLE_SNITCH_REVIEW=1` in the
PortOS install’s `.env` and restart PortOS with its normal startup command.
The check is off by default and only covers updates of the PortOS-managed
Grok Unified binary through Models → Harnesses or Review Hub.

After a successful update, Review Hub shows a **Review Little Snitch rules
after Grok update** card if both old and new executables verify as the xAI
agent-host for the same architecture and the versioned code identity advances.
This is a suggestion, not a report that your firewall had a matching rule.
Nothing runs as root, and PortOS does not read, import, or change firewall rules.
Unchanged or unverified identities do not get a carry-forward suggestion.

Use the [Little Snitch local rule editor](https://help.obdev.at/littlesnitch6/lsc-edit-rules)
to inspect the old host rules and preserve their owner, profile, lifetime,
action, direction, destinations, ports and helpers when adding a rule for the
new executable. Leave existing deny rules in place. If the old executable had
no rule, there is nothing to carry forward. Acknowledging the Review Hub card
does not change your firewall.

This does not add an unattended rules subscription or change firewall settings
for Codex, Claude, Antigravity, Node or Python.
