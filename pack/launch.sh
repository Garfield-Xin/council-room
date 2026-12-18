#!/bin/sh
set -eu
unset NODE_OPTIONS NODE_PATH NODE_COMPILE_CACHE
CDPATH=''
export CDPATH
cd -- "$(dirname -- "$0")/app"
case "${1-}" in
    --no-open) exec ../runtime/node server.mjs --no-open ;;
    '') exec ../runtime/node server.mjs ;;
    *) printf '%s\n' 'Usage: ./start.sh [--no-open]' >&2; exit 64 ;;
esac
