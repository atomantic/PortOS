#!/bin/sh
#
# PortOS sandbox guard: the package manager's script shell
# --------------------------------------------------------
# For an app whose installs and tests belong in Docker, PortOS points npm, pnpm
# and Yarn at this file (server/lib/agentGuard/sandbox.js). They hand it every
# package script, dependency lifecycle script and npx command. One that would
# run inside the repository is refused with the command that runs it contained.
# Anything outside the repository, such as a harness updating itself, passes.
#
# It stops a script from starting on the host by accident. It is not a boundary
# around the agent: a command that skips the package manager never reaches it.

here=$(pwd -P 2>/dev/null) || here=
root=$PORTOS_SANDBOX_ROOT

# True for a directory in the agent's checkout or in any other worktree of its
# repository, which an agent can cut elsewhere: they share one .git directory.
in_repository() {
  case "$1/" in
    "$root"/*) return 0 ;;
  esac
  [ -n "$PORTOS_SANDBOX_GIT_DIR" ] || return 1
  shared=$(cd "$1" 2>/dev/null && dir=$(git rev-parse --git-common-dir 2>/dev/null) && cd "$dir" 2>/dev/null && pwd -P)
  [ "$shared" = "$PORTOS_SANDBOX_GIT_DIR" ]
}

[ -n "$here" ] && [ -n "$root" ] && ! in_repository "$here" && exec /bin/sh "$@"

# A harness starts the operator's own MCP servers with npx from this directory.
# Let one through when the command npx put first on PATH is not the repository's:
# npx searches every parent's node_modules, so the answer comes from PATH itself.
# shellcheck disable=SC2154 # npm sets it
if [ -n "$root" ] && [ "$npm_lifecycle_event" = npx ] && [ "$1" = -c ]; then
  # npm 11 quotes the command name.
  name=${2%% *}
  name=${name#\'}
  name=${name%\'}
  case "$name" in
    */*) ;;
    *mcp*)
      # The file behind the link decides: npm link points a command at a checkout.
      found=$(command -v "$name" 2>/dev/null) && found=$(realpath "$found" 2>/dev/null) || found=
      case "$found" in
        /*) ! in_repository "${found%/*}" && exec /bin/sh "$@" ;;
      esac
      ;;
  esac
fi

{
  printf '🛑 PortOS: this app runs its installs, tests and builds in Docker, so this script did not run on the host.\n'
  printf 'Install:  node "%s" --phase install -- npm ci\n' "$PORTOS_CONTAINED_RUN"
  printf 'Validate: node "%s" --phase validate -- "npm test"\n' "$PORTOS_CONTAINED_RUN"
} >&2
exit 126
