#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
output=${1:?absolute empty output directory required}

python3 "$root/.github/rpg-runtime/candidate_descriptor.py" prepare "$output"

# Locate shared host tools when running inside a retrom-project workspace, or accept explicit CI env overrides.
workspace_tools=""
probe="$root"
for _ in 1 2 3 4 5 6; do
  if [[ -d "$probe/tools/emsdk-6.0.12-linux-x64" ]]; then
    workspace_tools="$probe/tools"
    break
  fi
  parent=$(dirname "$probe")
  [[ "$parent" == "$probe" ]] && break
  probe="$parent"
done

emsdk_root="${EMSDK_ROOT:-${workspace_tools:+$workspace_tools/emsdk-6.0.12-linux-x64}}"
if [[ -z "$emsdk_root" || ! -f "$emsdk_root/emsdk_env.sh" ]]; then
  echo "EMSDK_ROOT (Emscripten 6.0.12) not found" >&2
  exit 1
fi

# shellcheck source=/dev/null
source "$emsdk_root/emsdk_env.sh" >/dev/null

cmake_bin="${CMAKE_BIN:-${workspace_tools:+$workspace_tools/cmake-4.4.4-linux-x64/bin/cmake}}"
if [[ -n "$cmake_bin" && -x "$cmake_bin" ]]; then
  cmake_dir=$(dirname "$cmake_bin")
  export PATH="$cmake_dir:$PATH"
fi

node_bin="${EMSDK_NODE:-$(command -v node)}"
"$node_bin" --test "$root"/pcsx2-wasm/retrom/*.test.mjs

deps_dir="${DEPS_WASM_DIR:-${workspace_tools:+$workspace_tools/tabstationtoo-deps-wasm-emsdk6.0.12}}"
if [[ -z "$deps_dir" || ! -d "$deps_dir/lib" ]]; then
  deps_dir="$root/.retrom-build/deps-wasm"
  mkdir -p "$root/.retrom-build"
  (cd "$root/.retrom-build" && "$root/tools/wasm/build-dependencies-wasm.sh" "$deps_dir")
fi

build_dir="$root/.retrom-build/web"
mkdir -p "$root/.retrom-build"
emcmake cmake -S "$root" -B "$build_dir" -G Ninja -DCMAKE_BUILD_TYPE=Release \
  -DENABLE_TESTS=OFF -DENABLE_GSRUNNER=OFF \
  -DCMAKE_PREFIX_PATH="$deps_dir" -DCMAKE_FIND_ROOT_PATH="$deps_dir" \
  -DCMAKE_POLICY_VERSION_MINIMUM=3.5
ninja -C "$build_dir" pcsx2-wasm 2>&1 | tee "$build_dir/build.log"
if grep -n "signature mismatch" "$build_dir/build.log"; then
  echo "ERROR: wasm-ld reported signature mismatches" >&2
  exit 1
fi

esbuild_bin="${ESBUILD_BIN:-}"
if [[ -z "$esbuild_bin" && -n "$workspace_tools" ]]; then
  ws_root="$(dirname "$workspace_tools")"
  candidate_esbuild="$ws_root/project/retrom-runtime/node_modules/.bin/esbuild"
  if [[ -x "$candidate_esbuild" && "$("$candidate_esbuild" --version 2>/dev/null || true)" == "0.27.0" ]]; then
    esbuild_bin="$candidate_esbuild"
  fi
fi
if [[ -z "$esbuild_bin" || ! -x "$esbuild_bin" ]]; then
  bundler_dir="$root/.retrom-build/bundler"
  mkdir -p "$bundler_dir"
  if [[ ! -x "$bundler_dir/node_modules/.bin/esbuild" ]]; then
    cp "$root/.github/rpg-runtime/bundler/package.json" "$bundler_dir/"
    npm install --prefix "$bundler_dir" --cache "$root/.retrom-build/npm-cache" --no-audit --no-fund
  fi
  esbuild_bin="$bundler_dir/node_modules/.bin/esbuild"
fi

(
  cd "$root"
  "$esbuild_bin" pcsx2-wasm/retrom/pcsx2-retrom.mjs \
    --bundle --format=esm --platform=browser --target=es2022 \
    --outfile="$output/pcsx2-retrom.mjs"
)

cp "$build_dir/bin/pcsx2-wasm.js" "$build_dir/bin/pcsx2-wasm.wasm" "$build_dir/bin/pcsx2-wasm.data" "$output/"
python3 "$root/.github/rpg-runtime/licenses.py" "$root" "$output/LICENSE" "$emsdk_root/upstream/emscripten/LICENSE"
python3 "$root/.github/rpg-runtime/candidate_descriptor.py" finalize "$output" --core-id pcsx2
