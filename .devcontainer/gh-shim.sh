#!/bin/sh
# Gives gh the access token stored by `just token`, in every kind of shell
# (interactive, Claude Code's tool shell, scripts).
if [ -z "${GH_TOKEN:-}" ] && [ -r "${HOME}/.sandbox/token" ]; then
  GH_TOKEN="$(cat "${HOME}/.sandbox/token")"
  export GH_TOKEN
fi
exec /usr/bin/gh "$@"
