#!/bin/sh
# Known-bad fixture: unquoted expansion triggers SC2086. CI proves shellcheck
# still rejects this file; it is not executed.
set -eu
target="$1"
echo $target
