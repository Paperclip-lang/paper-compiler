#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
reference=$(cd -- "${1:-"$root/../paper-lang"}" && pwd -P)
clang=${PAPER_CLANG:-clang}
build="$root/build"
mkdir -p "$build"
staging=$(mktemp -d "$build/.bootstrap.XXXXXX")
trap 'rm -rf -- "$staging"' EXIT

if [[ ! -f "$reference/dist/cli.js" ]]; then
    (cd -- "$reference" && npm ci && npm run build)
fi

"$clang" -Wall -Wextra -Werror -O2 -fPIC -shared "$root/runtime/bootstrap.c" -o "$staging/libpaper-bootstrap.so"
PAPER_CLANG="$clang" node "$reference/dist/cli.js" build "$root/src/main.paper" -O2 -o "$staging/stage1"
cd -- "$staging"

PAPER_BOOT_SOURCE="$root/src/main.paper" ./stage1 > stage2.c
"$clang" -std=gnu11 -O2 -I "$root/runtime" stage2.c -ldl -lm -o stage2
PAPER_BOOT_SOURCE="$root/src/main.paper" ./stage2 > stage3.c
cmp stage2.c stage3.c
"$clang" -std=gnu11 -O2 -I "$root/runtime" stage3.c -ldl -lm -o stage3
PAPER_BOOT_SOURCE="$root/src/main.paper" ./stage3 > verified.c
cmp stage3.c verified.c
for artifact in libpaper-bootstrap.so stage1 stage2 stage3 stage2.c stage3.c; do
    mv -- "$artifact" "$build/$artifact"
done
printf 'Bootstrap verified: stage 2 and stage 3 emit identical C from the Paper compiler source.\n'
