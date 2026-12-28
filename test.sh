#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
export PAPER_REFERENCE=${1:-"$root/../paper-lang"}
cd -- "$root"
./bootstrap.sh "$PAPER_REFERENCE"
node --test tests/*.test.mjs
