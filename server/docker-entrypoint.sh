#!/bin/sh
# `coach start`, `coach add-user <name> [time zone]`, `coach reset-link [name]` inside the container.
# Gives up root first and works as the owner of the data folder, so the files there stay yours.
set -e
umask 077
if [ "$(id -u)" = 0 ]; then
  owner=$(stat -c %u /data)
  group=$(stat -c %g /data)
  if [ "$owner" = 0 ]; then
    owner=1000 group=1000
    chown "$owner:$group" /data
  fi
  exec setpriv --reuid="$owner" --regid="$group" --clear-groups "$0" "$@"
fi
case "$1" in
  start) exec node /app/src/index.js ;;
  add-user | reset-link) exec node /app/src/cli.js "$@" ;;
  *) exec "$@" ;;
esac
