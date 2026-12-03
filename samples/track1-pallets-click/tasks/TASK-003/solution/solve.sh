#!/usr/bin/env bash
set -euo pipefail
cd /workspace
git apply --whitespace=nowarn /solution/solution.patch || patch -p1 < /solution/solution.patch
