#!/usr/bin/env bash
# Installs bubblewrap before running the native Linux containment contract.
#
# Hosted workers can hang on a slow Ubuntu mirror or briefly fail DNS
# resolution. Retry those two acquisition failures once; all other install and
# test failures stay visible and fail closed.
set -euo pipefail

if (( $# == 0 )); then
  echo 'Usage: ci-install-containment-tools.sh <containment-test-command> [args...]' >&2
  exit 2
fi

# The first attempt is short so a hung mirror costs less; the retry keeps the
# full budget, so a slow but healthy update still gets 120 s on its second try.
APT_UPDATE_FIRST_TIMEOUT_SECONDS="${APT_UPDATE_FIRST_TIMEOUT_SECONDS:-60}"
APT_UPDATE_TIMEOUT_SECONDS="${APT_UPDATE_TIMEOUT_SECONDS:-120}"
APT_INSTALL_TIMEOUT_SECONDS="${APT_INSTALL_TIMEOUT_SECONDS:-120}"
log_dir="$(mktemp -d)"
trap 'rm -rf "$log_dir"' EXIT

# timeout(1) exits 124 when it stops the command and 137 when --kill-after
# has to SIGKILL it.
is_timeout_status() {
  [[ "$1" == 124 || "$1" == 137 ]]
}

# Runs one index update with its output captured to a file, printed only when
# it fails. Sets APT_UPDATE_STATUS to the real exit status of `sudo timeout`.
apt_update() {
  local attempt="$1" timeout_seconds="$2"
  local output="$log_dir/apt-update-$attempt.log"
  local started=$SECONDS elapsed
  APT_UPDATE_STATUS=0
  echo "APT index update attempt ${attempt}/2 (timeout ${timeout_seconds}s)"
  # set -e would exit on the failed pipeline before its status is read, so read
  # timeout's own status from PIPESTATUS inside this window.
  set +e
  sudo timeout --kill-after=5 "$timeout_seconds" apt-get \
    -o APT::Update::Error-Mode=any update -qq 2>&1 | cat >"$output"
  APT_UPDATE_STATUS=${PIPESTATUS[0]}
  set -e
  if (( APT_UPDATE_STATUS == 0 )); then
    return 0
  fi
  elapsed=$((SECONDS - started))
  if is_timeout_status "$APT_UPDATE_STATUS"; then
    echo "APT index update attempt ${attempt}/2 timed out after ${elapsed}s (exit ${APT_UPDATE_STATUS})."
  else
    echo "APT index update attempt ${attempt}/2 failed with exit ${APT_UPDATE_STATUS} after ${elapsed}s."
  fi
  if [[ -s "$output" ]]; then
    echo "Last lines of APT index update attempt ${attempt}:"
    tail -n 40 "$output"
  else
    echo "APT index update attempt ${attempt} printed no output (apt-get -qq is silent until it finishes)."
  fi
  return 1
}

first_status=0
apt_update 1 "$APT_UPDATE_FIRST_TIMEOUT_SECONDS" || first_status=$APT_UPDATE_STATUS
if (( first_status != 0 )); then
  if is_timeout_status "$first_status"; then
    reason='timeout'
  elif grep -Eiq 'Temporary failure resolving|Could not resolve' "$log_dir/apt-update-1.log"; then
    reason='temporary DNS resolution error'
  else
    echo "::error title=Containment prerequisite unavailable::APT index update failed with exit ${first_status} without a timeout or temporary DNS resolution error; no containment test ran." >&2
    exit 1
  fi
  echo "Retrying APT index update once after a ${reason}."
  if ! apt_update 2 "$APT_UPDATE_TIMEOUT_SECONDS"; then
    echo "::error title=Containment prerequisite unavailable::APT index update still failed on the retry after a ${reason}; no containment test ran." >&2
    exit 1
  fi
fi

if ! sudo timeout --kill-after=5 "$APT_INSTALL_TIMEOUT_SECONDS" apt-get install -y bubblewrap; then
  echo '::error title=Containment prerequisite unavailable::bubblewrap installation failed; no containment test ran.' >&2
  exit 1
fi

if [[ "$(dpkg-query --show --showformat='${Status}' bubblewrap 2>/dev/null)" != 'install ok installed' ]]; then
  echo '::error title=Containment prerequisite unavailable::APT completed but dpkg does not report bubblewrap installed; no containment test ran.' >&2
  exit 1
fi

if ! command -v bwrap >/dev/null 2>&1 || ! bwrap --version >/dev/null 2>&1; then
  echo '::error title=Containment prerequisite unavailable::APT completed but bubblewrap is not available; no containment test ran.' >&2
  exit 1
fi

"$@"
