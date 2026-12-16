#!/bin/bash
# Ephemeral GitHub Ubuntu runner only. The browsers require only Ubuntu
# packages. An unrelated Microsoft feed returned 403 during apt-get update.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_OS:-} == Linux ]]
case "${1:-}" in chromium|webkit) ;; *) exit 2 ;; esac
(
  # Keep the runner's own signed Noble mirrors, updates and security feeds.
  # Scope this to Playwright's two apt calls and retain all signature checks.
  if [[ -s /etc/apt/sources.list.d/ubuntu.sources ]]; then
    config=$(sudo mktemp /etc/apt/apt.conf.d/99pfbrowserXXXXXXXX)
    trap 'sudo rm -f -- "$config"' EXIT
    printf '%s\n' 'Dir::Etc::sourcelist "/etc/apt/sources.list.d/ubuntu.sources";' \
      'Dir::Etc::sourceparts "-";' 'Acquire::Retries "3";' | sudo tee "$config" >/dev/null
    sudo chmod 644 "$config"
  fi
  node_modules/.bin/playwright install-deps "$1"
)
node_modules/.bin/playwright install "$1"
