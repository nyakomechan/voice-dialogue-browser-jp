import { resolve } from 'node:path';
import { defineConfig } from 'vite';

// COOP/COEP ヘッダ不要（全 Wasm をシングルスレッド SIMD で統一）
// GitHub Pages (https://<user>.github.io/voice-dialogue-browser-jp/) 対応
export default defineConfig({
  base: '/voice-dialogue-browser-jp/',
  worker: {
    format: 'es',
  },
  optimizeDeps: {
    // chibi-runtime の内部 Wasm ロード解決を Vite pre-bundle で壊さないため除外
    exclude: ['chibi-runtime'],
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
  },
  build: {
    target: 'es2022',
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
        testHarness: resolve(__dirname, 'test-harness.html'),
      },
    },
  },
});
