#!/usr/bin/env bash
# Installs ffmpeg and, for DB jobs, the service-major PostgreSQL client on a
# GitHub-hosted Ubuntu runner within a bounded network budget.
#
# apt's own retries and timeouts cannot bound a connection that trickles bytes,
# and a slow runner mirror has eaten the whole step before (#10369, #10562).
# So the download phase runs under a wall-clock budget: the runner's mirror gets
# APT_PRIMARY_BUDGET_SECONDS, then the Ubuntu sources are pointed at the
# official archive and the download resumes (finished .debs stay cached) until
# APT_TOTAL_BUDGET_SECONDS. If no Ubuntu package indexes are available,
# re-read the runner sources before falling back to signed archive sources.
# A complete verified cache can provision the tools without modifying dpkg's state.
# Other installs run from the local archive directory with --no-download.
#
# APT_ROOT exists only so the contract test can run this against a fake tree.
set -euo pipefail

INCLUDE_POSTGRES="${INCLUDE_POSTGRES-true}"
ROOT="${APT_ROOT:-}"
PRIMARY_BUDGET="${APT_PRIMARY_BUDGET_SECONDS:-15}"
TOTAL_BUDGET="${APT_TOTAL_BUDGET_SECONDS:-390}"
# The HTTP archive can trickle while the same index is reachable over HTTPS.
OFFICIAL_ARCHIVE='https://archive.ubuntu.com/ubuntu/'
# PGDG APT signing key ACCC4CF8 (B97B 0AFC AA1A 47F0 44F2 44A0 7FCC 7D46 ACCC 4CF8),
# verified 2026-12-27 against https://www.postgresql.org/media/keys/ACCC4CF8.asc.
PGDG_KEY_URL='https://www.postgresql.org/media/keys/ACCC4CF8.asc'
PGDG_KEY_SHA256='0144068502a1eddd2a0280ede10ef607d1ec592ce819940991203941564e8e76'
SOURCE_URI_LINE='^[[:space:]]*(deb(-src)?[[:space:]]|URIs:[[:space:]])'
# The runner's Azure mirror, by URL or through its mirror list.
RUNNER_MIRROR='(mirror\+file:/etc/apt/apt-mirrors\.txt|https?://[a-z0-9.-]+\.archive\.ubuntu\.com/ubuntu/?)'
PACKAGES=(ffmpeg)
TOOLS=(ffmpeg ffprobe)
case "$INCLUDE_POSTGRES" in
  true)
    : "${PG_MAJOR:?PG_MAJOR must name the PostgreSQL service major}"
    PACKAGES=("postgresql-client-${PG_MAJOR}" ffmpeg)
    TOOLS+=(psql pg_dump pg_restore pg_isready)
    ;;
  false) ;;
  *) echo "INCLUDE_POSTGRES must be true or false" >&2; exit 1 ;;
esac
APT_OPTS=(-o Acquire::Retries=3 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 -o Acquire::Languages=none)
APT_INSTALL_OPTS=(install -y --no-install-recommends)
# Use only the Ubuntu sources and, for DB jobs, the signed PGDG source.
# Link the runner's Ubuntu files so mirror fallback can replace them in place.
APT_SOURCEPARTS_DIR=$(mktemp -d)
trap 'rm -rf -- "$APT_SOURCEPARTS_DIR"' EXIT
chmod 755 "$APT_SOURCEPARTS_DIR"
ubuntu_sourceparts=()
remove_ubuntu_links() {
  local src
  for src in ${ubuntu_sourceparts[@]+"${ubuntu_sourceparts[@]}"}; do
    rm -- "${APT_SOURCEPARTS_DIR}/${src##*/}"
  done
}

load_ubuntu_sources() {
  local src
  remove_ubuntu_links
  ubuntu_sourceparts=()
  shopt -s nullglob
  for src in "${ROOT}/etc/apt/sources.list.d/"ubuntu*.sources "${ROOT}/etc/apt/sources.list.d/"ubuntu*.list; do
    [[ -f "$src" ]] || continue
    ubuntu_sourceparts+=("$src")
    ln -s "$src" "${APT_SOURCEPARTS_DIR}/${src##*/}"
  done
  shopt -u nullglob
}
load_ubuntu_sources
resolution_errors="${APT_SOURCEPARTS_DIR}/.resolution-errors"
APT_SOURCE_OPTS=(-o "Dir::Etc::sourceparts=${APT_SOURCEPARTS_DIR}")
APT_OPTS+=("${APT_SOURCE_OPTS[@]}")
ARCHIVES="${ROOT}/var/cache/apt/archives"
PRIVATE_RUNTIME=''
PRIVATE_READY=false

fail() {
  echo "::error title=CI tool installation failed::$1 No test ran; this is an installation failure, not a test failure." >&2
  exit 1
}

# Runs a command with whatever remains of the budget ending at second $1.
bounded() {
  local remaining=$(( $1 - SECONDS ))
  shift
  (( remaining > 0 )) || return 124
  timeout --kill-after=10 "$remaining" "$@"
}

# A private runtime avoids dpkg's serial unpack/configure cycle and scopes the
# library path to the wrappers so other programs still use the runner's libraries.
prepare_private_runtime() {
  local tool multiarch libdir library_path executable version_flag
  multiarch=$(dpkg-architecture -qDEB_HOST_MULTIARCH) || return
  PRIVATE_RUNTIME=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/portos-ci-tools.XXXXXXXX") || return
  mkdir "$PRIVATE_RUNTIME/packages" "$PRIVATE_RUNTIME/payload" "$PRIVATE_RUNTIME/bin" || return
  # Batch archives per shell, keeping each archive in a separate tree for assembly.
  # shellcheck disable=SC2016 # The extractor shell expands its own arguments.
  printf '%s\0' "$@" | xargs -0 -P 4 -n 20 bash -ec '
    destination=$1
    shift
    for archive; do
      dpkg-deb --extract "$archive" "$destination/${archive##*/}"
    done
  ' _ "$PRIVATE_RUNTIME/packages" || return
  cp -al -- "$PRIVATE_RUNTIME/packages/"*/. "$PRIVATE_RUNTIME/payload/" || return
  libdir="$PRIVATE_RUNTIME/payload/usr/lib/$multiarch"
  # Ubuntu's libpulse0 places libpulsecommon in a separate loader directory.
  library_path="$libdir:$libdir/pulseaudio:$PRIVATE_RUNTIME/payload/lib/$multiarch"
  for tool in "${TOOLS[@]}"; do
    case "$tool" in
      ffmpeg|ffprobe)
        executable="$PRIVATE_RUNTIME/payload/usr/bin/$tool"
        version_flag=-version
        ;;
      *)
        # Use the service-major client directly, without postgresql-common's pg_wrapper.
        executable="$PRIVATE_RUNTIME/payload/usr/lib/postgresql/${PG_MAJOR}/bin/$tool"
        version_flag=--version
        ;;
    esac
    printf '#!/bin/bash\nexport LD_LIBRARY_PATH=%q\nexec %q "$@"\n' \
      "$library_path" "$executable" > "$PRIVATE_RUNTIME/bin/$tool" || return
    chmod +x "$PRIVATE_RUNTIME/bin/$tool" || return
    "$PRIVATE_RUNTIME/bin/$tool" "$version_flag" >/dev/null || return
  done
  printf '%s\n' "$PRIVATE_RUNTIME/bin" >> "$GITHUB_PATH" || return
  PRIVATE_READY=true
}

# apt accepts an existing archive by size alone. Only import restored downloads
# whose SHA256 matches the current signed index, never cached indexes or state.
restore_archives() {
  [[ -n "${APT_PACKAGE_CACHE:-}" ]] || return 0
  local manifest="$1" uri filename _size hash result expected=0
  local cached=("$APT_PACKAGE_CACHE/"*.deb) checksums=() verified=()
  [[ -f "${cached[0]:-}" ]] || return 0
  while read -r uri filename _size hash; do
    [[ "$uri" == \'* ]] || continue
    expected=$((expected + 1))
    [[ "$hash" =~ ^SHA256:[a-fA-F0-9]{64}$ && "$filename" =~ ^[a-zA-Z0-9][a-zA-Z0-9.+_~%:-]*\.deb$ ]] || continue
    [[ -f "${APT_PACKAGE_CACHE}/${filename}" ]] || continue
    checksums+=("${hash#SHA256:}  ${filename}")
  done <<< "$manifest"
  (( ${#checksums[@]} > 0 )) || return 0

  # A mismatch makes sha256sum exit nonzero but leaves the other results usable.
  while IFS= read -r result; do
    case "$result" in
      *': OK')
        filename=${result%: OK}
        verified+=("${APT_PACKAGE_CACHE}/${filename}")
        echo "♻️ Reused verified APT package ${filename}"
        ;;
      *': FAILED'*)
        echo "♻️ Ignoring invalid cached APT package ${result%%: FAILED*}; APT will download it again"
        ;;
    esac
  done < <(cd "$APT_PACKAGE_CACHE" && printf '%s\n' "${checksums[@]}" | LC_ALL=C sha256sum --check 2>/dev/null)
  (( ${#verified[@]} > 0 )) || return 0
  if [[ -n "${GITHUB_PATH:-}" ]] &&
    (( ${#verified[@]} == expected )); then
    local started=$SECONDS
    if prepare_private_runtime "${verified[@]}"; then
      echo "⏱ Verified private CI tool runtime prepared in $((SECONDS - started))s"
      return 0
    fi
    if [[ -n "$PRIVATE_RUNTIME" ]]; then
      rm -rf -- "$PRIVATE_RUNTIME"
    fi
    echo '♻️ Private CI tool runtime unavailable; installing through APT'
  fi
  sudo install -d "$ARCHIVES" &&
    sudo install -m 644 -t "$ARCHIVES" -- "${verified[@]}"
}

download_by() {
  local manifest status=0 started=$SECONDS
  apt_stage='index refresh'
  # APT can otherwise exit successfully and reuse old indexes after a fetch error.
  bounded "$1" sudo apt-get "${APT_OPTS[@]}" update --error-on=any || return
  echo "⏱ APT indexes refreshed in $((SECONDS - started))s"
  started=$SECONDS
  apt_stage='package resolution'
  # Resolve even on a cold cache. Use the same signed-index manifest to verify
  # restored archives, leaving APT's normal dependency and trust checks in place.
  manifest=$(bounded "$1" sudo env LC_ALL=C apt-get "${APT_OPTS[@]}" \
    -o "Dir::Cache::archives=${ARCHIVES}/verify-empty" -o Acquire::ForceHash=sha256 \
    --print-uris "${APT_INSTALL_OPTS[@]}" "${PACKAGES[@]}" 2>"$resolution_errors") || status=$?
  [[ ! -s "$resolution_errors" ]] || cat "$resolution_errors" >&2
  (( status == 0 )) || return "$status"
  apt_stage='cache restoration'
  restore_archives "$manifest" || return
  [[ "$PRIVATE_READY" == false ]] || return 0
  apt_stage='archive download'
  bounded "$1" sudo apt-get "${APT_OPTS[@]}" "${APT_INSTALL_OPTS[@]}" --download-only "${PACKAGES[@]}" || return
  echo "⏱ APT archives ready in $((SECONDS - started))s"
}

if [[ "$INCLUDE_POSTGRES" == true ]]; then
  # Ubuntu's default repository only supplies its bundled PostgreSQL major.
  # Use PostgreSQL's signed repository for the service's major.
  keyring="${ROOT}/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc"
  staged_key="${APT_SOURCEPARTS_DIR}/.pgdg-key.asc"
  # Retry connection stalls; --retry-max-time caps the total so the apt budgets below still hold.
  curl --fail --silent --show-error --connect-timeout 15 --max-time 30 --retry 4 --retry-all-errors --retry-delay 3 --retry-max-time 100 -o "$staged_key" "$PGDG_KEY_URL" ||
    fail "Failed to download the PostgreSQL APT signing key (${PGDG_KEY_URL})."
  printf '%s  %s\n' "$PGDG_KEY_SHA256" "$staged_key" | LC_ALL=C sha256sum --check >/dev/null 2>&1 ||
    fail "PostgreSQL APT signing key checksum mismatch (expected ${PGDG_KEY_SHA256})."
  sudo install -d "$(dirname "$keyring")"
  sudo install -m 644 "$staged_key" "$keyring"
  rm -f -- "$staged_key"
  # shellcheck source=/dev/null
  . "${ROOT}/etc/os-release"
  echo "deb [signed-by=${keyring#"$ROOT"}] https://apt.postgresql.org/pub/repos/apt ${VERSION_CODENAME}-pgdg main" > "${APT_SOURCEPARTS_DIR}/pgdg.list"
fi

apt_timed_out() {
  # GNU timeout also returns 137 if its kill-after grace period expires.
  [[ "$1" == 124 ]] || [[ "$1" == 137 && "$SECONDS" -ge "$2" ]]
}

describe_sources() {
  local legacy_source="${ROOT}/etc/apt/sources.list" legacy_present=no mirror_match=no source
  [[ ! -f "$legacy_source" ]] || legacy_present=yes
  mirror_sources=()
  while IFS= read -r source; do
    mirror_sources+=("$source")
  done < <(grep -lE "${SOURCE_URI_LINE}.*${RUNNER_MIRROR}" "$legacy_source" ${ubuntu_sourceparts[@]+"${ubuntu_sourceparts[@]}"} 2>/dev/null || true)
  (( ${#mirror_sources[@]} == 0 )) || mirror_match=yes
  source_summary="Recognized Ubuntu source-parts files: ${#ubuntu_sourceparts[@]}; legacy source file present: ${legacy_present}; replaceable runner mirror URI match: ${mirror_match}."
}

missing_ubuntu_indexes() {
  local indexes
  [[ "$1" == 100 && "$apt_stage" == 'package resolution' ]] || return 1
  grep -Fxq 'E: Unable to locate package ffmpeg' "$resolution_errors" || return 1
  # Query usable package indexes, including cache hits from the refresh.
  # PGDG indexes do not count as Ubuntu indexes.
  indexes=$(bounded "$PRIMARY_BUDGET" sudo apt-get "${APT_OPTS[@]}" indextargets \
    'Origin: Ubuntu' 'Identifier: Packages') || return 1
  [[ -z "$indexes" ]]
}

use_official_sources() {
  # shellcheck source=/dev/null
  . "${ROOT}/etc/os-release"
  remove_ubuntu_links
  APT_SOURCE_OPTS+=(-o Dir::Etc::sourcelist=/dev/null)
  APT_OPTS+=(-o Dir::Etc::sourcelist=/dev/null)
  cat > "${APT_SOURCEPARTS_DIR}/ubuntu-official.sources" <<EOF
Types: deb
URIs: ${OFFICIAL_ARCHIVE}
Suites: ${VERSION_CODENAME} ${VERSION_CODENAME}-updates
Components: main restricted universe multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg

Types: deb
URIs: https://security.ubuntu.com/ubuntu/
Suites: ${VERSION_CODENAME}-security
Components: main restricted universe multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
EOF
}

download_status=0
download_by "$PRIMARY_BUDGET" || download_status=$?
retried_sources=false
if missing_ubuntu_indexes "$download_status"; then
  retried_sources=true
  echo '⚠️ APT could not locate ffmpeg with no Ubuntu package indexes; re-reading runner sources after 2s.'
  download_status=0
  bounded "$PRIMARY_BUDGET" sleep 2 || download_status=$?
  if (( download_status == 0 )); then
    load_ubuntu_sources
    download_by "$PRIMARY_BUDGET" || download_status=$?
  fi
fi
if (( download_status != 0 )); then
  describe_sources
  if apt_timed_out "$download_status" "$PRIMARY_BUDGET"; then
    (( ${#mirror_sources[@]} > 0 )) ||
      fail "APT ${apt_stage} exceeded the ${PRIMARY_BUDGET}s budget with no runner mirror URI to replace. ${source_summary}"
    echo "⚠️ APT ${apt_stage} exceeded the ${PRIMARY_BUDGET}s runner mirror budget; switching to ${OFFICIAL_ARCHIVE}. ${source_summary}"
    sudo sed -i -E "/${SOURCE_URI_LINE}/s#${RUNNER_MIRROR}#${OFFICIAL_ARCHIVE}#g" "${mirror_sources[@]}"
  elif "$retried_sources" && missing_ubuntu_indexes "$download_status"; then
    echo "⚠️ APT still has no Ubuntu package indexes after re-reading runner sources; switching to signed official sources. ${source_summary}"
    use_official_sources
  else
    fail "APT ${apt_stage} failed (exit ${download_status}). ${source_summary}"
  fi
  download_status=0
  download_by "$TOTAL_BUDGET" || download_status=$?
  if (( download_status != 0 )); then
    describe_sources
    if apt_timed_out "$download_status" "$TOTAL_BUDGET"; then
      fail "APT ${apt_stage} did not finish with the official archive within ${TOTAL_BUDGET}s. ${source_summary}"
    fi
    fail "APT ${apt_stage} failed after switching to the official archive (exit ${download_status}). ${source_summary}"
  fi
fi

if [[ "$PRIVATE_READY" == true ]]; then
  echo "✅ Prepared ${TOOLS[*]} in ${SECONDS}s"
  exit 0
fi

# A disposable runner doesn't need a kernel/service restart scan after installing test tools.
install_started=$SECONDS
sudo env DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l NEEDRESTART_SUSPEND=1 \
  apt-get "${APT_SOURCE_OPTS[@]}" -o APT::Keep-Downloaded-Packages=true \
  -o Dpkg::Options::=--force-unsafe-io "${APT_INSTALL_OPTS[@]}" --no-download "${PACKAGES[@]}" ||
  fail "Downloaded packages did not install."
echo "⏱ APT packages installed in $((SECONDS - install_started))s"
# Only the designated cache writer (APT_STAGE_CACHE=true) stages archives.
# Pull requests and the other shards skip copying 80+ archives that nothing
# would upload, and parallel writers would race on the same cache key.
if [[ -n "${APT_PACKAGE_CACHE:-}" && "${APT_STAGE_CACHE:-}" == true && "${GITHUB_EVENT_NAME:-}" != pull_request ]]; then
  stage_started=$SECONDS
  archives=()
  for archive in "$ARCHIVES/"*.deb; do
    [[ -f "$archive" ]] || continue
    archives+=("$archive")
  done
  if (( ${#archives[@]} > 0 )); then
    mkdir -p "$APT_PACKAGE_CACHE"
    install -m 644 -t "$APT_PACKAGE_CACHE" -- "${archives[@]}"
    echo "⏱ APT archives staged for caching in $((SECONDS - stage_started))s"
  fi
fi
if [[ "$INCLUDE_POSTGRES" == true ]]; then
  echo "/usr/lib/postgresql/${PG_MAJOR}/bin" >> "$GITHUB_PATH"
fi
echo "✅ Installed ${PACKAGES[*]} in ${SECONDS}s"
