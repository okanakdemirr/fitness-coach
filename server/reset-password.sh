#!/usr/bin/env bash
# Opens a page in this computer's browser to set a new FitCoach password. The link works once, for 15 minutes.
# Usage: ./reset-password.sh [username]   (the name may be left out while there is only one user)
set -euo pipefail
HOST="${FITCOACH_HOST:-okan-msi}"
NAME="${1:-}"
[[ "$NAME" =~ ^[A-Za-z0-9._-]*$ ]] || { echo "Unexpected characters in the username" >&2; exit 1; }
URL=$(ssh "$HOST" "cd ~/apps/fitcoach && env \$(systemctl --user show fitcoach -p Environment --value) ~/.local/node/bin/node src/cli.js reset-link $NAME")
[[ "$URL" == https://* ]] || { echo "The server did not return a link" >&2; exit 1; }
open "$URL"
echo "Set your new password in the browser window that just opened."
