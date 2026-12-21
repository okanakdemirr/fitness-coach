#!/usr/bin/env bash
# Builds, copies the server to the MSI and restarts it. Data lives in ~/apps/fitcoach/data and is never touched.
set -euo pipefail
cd "$(dirname "$0")"
HOST="${1:-okan-msi}"
npm test
ssh "$HOST" 'mkdir -p ~/apps/fitcoach/data ~/.config/systemd/user && chmod 700 ~/apps/fitcoach ~/apps/fitcoach/data'
rsync -a --delete src dist package.json package-lock.json "$HOST:apps/fitcoach/"
rsync -a fitcoach.service fitcoach-backup.service fitcoach-backup.timer "$HOST:.config/systemd/user/"
ssh "$HOST" 'export PATH="$HOME/.local/node/bin:$PATH"; cd ~/apps/fitcoach && npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
  && systemctl --user daemon-reload && systemctl --user enable fitcoach && systemctl --user enable --now fitcoach-backup.timer && systemctl --user restart fitcoach \
  && sleep 2 && curl -fsS http://127.0.0.1:8095/health'
