# Voice Dialogue (Browser) — Phase 0 基盤プロジェクト

Android Chrome + PC 向けブラウザ完結型音声対話システムの Phase 0 基盤一式です。

## Phase 0 で確認済みの `chibi-runtime@0.4.0` 実仕様

- `chibi-runtime` 本体から `build` (`"relaxed" | "simd"`), `relaxed` (`boolean`), `memoryMB(module)` を取得可能。
- `FetchOptions.progress?: (fraction: number) => void`（0〜1 の進捗率）に対応（`AsrOutbound` / `TtsOutbound` の `load_progress` に反映済み）。
- `chibi-runtime/asr` の `recognize(samples)` は `{ sel, ctc, kana, ... }` を返し、`sel` が空の場合は `ctc` へフォールバックする仕様。
- `chibi-runtime/tts` の `Speaker.speak(text, { voice, speed: 1 })` は `{ audio: Float32Array, sampleRate: number, phonemes }` を返す。

## セットアップ & 検証コマンド

```bash
npm install
npm run typecheck   # tsc --noEmit
npm run test:unit   # Vitest (worker-bridge / silero-vad-adapter)
npm run dev         # http://127.0.0.1:5173
```

## Android Chrome 実機デバッグ（Secure Context 維持）

USB デバッグを有効にした Android 端末を接続し、以下を実行したうえで Android Chrome から `http://localhost:5173` を開いてください。

```bash
adb reverse tcp:5173 tcp:5173
```

画面上の環境診断（`isSecureContext: true`, `chibiWasmBuild`, `audioWorkletSupported`, `wakeLockSupported`）と `chibi-tts` 疎通テストを確認できます。

## Silero VAD v5 Wasm ビルド（Rust + tract-onnx）

ローカル環境に Rust と `wasm-pack` がある場合は、`rust/silero-vad-wasm/` からシングルスレッド Wasm SIMD をビルドできます（COOP / COEP 不要）。

```bash
rustup target add wasm32-unknown-unknown
cd rust/silero-vad-wasm
chmod +x build.sh
./build.sh
```
