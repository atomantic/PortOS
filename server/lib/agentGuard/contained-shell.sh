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

# The shared .git directory, equal for every worktree of one repository.
common_git_dir() {
  dir=$(git rev-parse --git-common-dir 2>/dev/null) && cd "$dir" 2>/dev/null && pwd -P
}

inside=0
if [ -z "$here" ] || [ -z "$root" ]; then
  inside=1
else
  case "$here/" in
    "$root"/*) inside=1 ;;
    # An agent can cut another worktree of the same repository elsewhere.
    *) [ -n "$PORTOS_SANDBOX_GIT_DIR" ] && [ "$(common_git_dir)" = "$PORTOS_SANDBOX_GIT_DIR" ] && inside=1 ;;
  esac
fi
[ "$inside" -eq 0 ] && exec /bin/sh "$@"

# A harness starts the operator's own MCP servers with npx from this directory.
# Let those through unless the name resolves to something the repository ships.
# shellcheck disable=SC2154 # npm sets it
if [ "$npm_lifecycle_event" = npx ] && [ "$1" = -c ]; then
  name=${2%% *}
  case "$name" in
    */*) ;;
    *mcp*) [ -e "$here/node_modules/.bin/$name" ] || exec /bin/sh "$@" ;;
  esac
fi

{
  printf '🛑 PortOS: this app runs its installs, tests and builds in Docker, so this script did not run on the host.\n'
  printf 'Install:  node "%s" --phase install -- npm ci\n' "$PORTOS_CONTAINED_RUN"
  printf 'Validate: node "%s" --phase validate -- "npm test"\n' "$PORTOS_CONTAINED_RUN"
} >&2
exit 126
