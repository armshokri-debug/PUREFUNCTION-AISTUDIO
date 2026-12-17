#!/bin/bash
# Local build only. No SSH, signing, backup, SQL or activation.
set -euo pipefail
cd "$(dirname "$0")"
shasum -a 256 -c SHA256SUMS
previous="$HOME/Downloads/PF-Stabilize-af40e82-Rebuilt.command"
output="$HOME/Downloads/PF-Final-Coach.command"
if [ "$#" -ge 1 ]; then previous="$1"; fi
if [ "$#" -ge 2 ]; then output="$2"; fi
if [ "$#" -gt 2 ]; then exit 2; fi
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
python3 -I -m zipfile -e source.zip "$work"
python3 -I "$work/scripts/release/final-coach-release.py" --freeze "$PWD" "$previous" "$output"
