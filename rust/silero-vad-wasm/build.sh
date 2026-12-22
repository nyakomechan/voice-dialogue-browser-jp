#!/usr/bin/env bash
set -euo pipefail

# シングルスレッド Wasm SIMD ビルド（COOP/COEP 不要）
export RUSTFLAGS="-C target-feature=+simd128"

wasm-pack build \
  --target web \
  --release \
  --out-dir ../../public/wasm/silero-vad

echo "Built Silero VAD v5 Wasm into public/wasm/silero-vad/"
