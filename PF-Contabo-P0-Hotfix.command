#!/bin/bash
# Source-only freezer. The generated single Mac command defaults to prepare.
set -euo pipefail
cd "$(dirname "$0")"
exec python3 -I scripts/release/freeze-stabilization.py "$@"
