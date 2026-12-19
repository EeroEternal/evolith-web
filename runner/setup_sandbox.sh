#!/usr/bin/env bash
# Prepare a Railway sandbox (root) as the Evolith workflow runtime.
# Clones the public repo and installs CPU-only Python deps for the CLI.
set -euo pipefail

REPO_DIR="${EVOLITH_REPO_DIR:-/opt/evolith}"
REPO_URL="${EVOLITH_REPO_URL:-https://github.com/EeroEternal/evolith.git}"

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends rsync openssh-client ca-certificates

if [[ ! -d "$REPO_DIR/.git" ]]; then
  git clone --depth 1 "$REPO_URL" "$REPO_DIR"
else
  git -C "$REPO_DIR" fetch --depth 1 origin main
  git -C "$REPO_DIR" checkout --detach origin/main
fi

cd "$REPO_DIR"
uv sync --python 3.12 --no-dev
.venv/bin/evolith --help >/dev/null
echo "sandbox ready: $REPO_DIR"
