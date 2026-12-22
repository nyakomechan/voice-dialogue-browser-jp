import { build as chibiWasmBuild, relaxed as chibiRelaxed } from 'chibi-runtime';
import { load as loadTts } from 'chibi-runtime/tts';

const diagEl = document.getElementById('diag');
const smokeBtn = document.getElementById('btn-smoke') as HTMLButtonElement | null;
const smokeLogEl = document.getElementById('smoke-log');

function renderDiagnostics(): void {
  const report = {
    userAgent: navigator.userAgent,
    isSecureContext: window.isSecureContext,
    crossOriginIsolated: window.crossOriginIsolated,
    audioWorkletSupported: typeof AudioWorkletNode !== 'undefined',
    mediaDevicesSupported: Boolean(navigator.mediaDevices?.getUserMedia),
    wakeLockSupported: 'wakeLock' in navigator,
    chibiWasmBuild,
    chibiRelaxedSimd: chibiRelaxed,
  };
  if (diagEl) {
    diagEl.textContent = JSON.stringify(report, null, 2);
  }
}

async function runTtsSmokeTest(): Promise<void> {
  if (!smokeLogEl || !smokeBtn) return;
  smokeBtn.disabled = true;
  smokeLogEl.textContent = 'chibi-tts モデル読み込み中...';

  try {
    const t0 = performance.now();
    const speaker = await loadTts('chibi-tts', {
      progress: (fraction) => {
        smokeLogEl.textContent = `chibi-tts 読み込み中: ${Math.round(fraction * 100)}%`;
      },
    });
    const loadMs = Math.round(performance.now() - t0);

    const t1 = performance.now();
    const { audio, sampleRate } = speaker.speak('こんにちは。フェーズゼロの疎通テストです。', {
      voice: 'mio',
      speed: 1,
    });
    const synthMs = performance.now() - t1;
    const durationSec = audio.length / sampleRate;
    const rtfx = durationSec / (synthMs / 1000);

    // ブラウザ再生確認（ユーザー操作イベント経由のため AudioContext 初期化可能）
    const ctx = new AudioContext();
    const buf = ctx.createBuffer(1, audio.length, sampleRate);
    buf.copyToChannel(new Float32Array(audio), 0);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    src.start();

    smokeLogEl.textContent = JSON.stringify(
      {
        status: 'OK',
        wasmBuild: chibiWasmBuild,
        voices: speaker.voices,
        sampleRate,
        loadMs,
        synthMs: Number(synthMs.toFixed(1)),
        audioDurationSec: Number(durationSec.toFixed(2)),
        rtfx: Number(rtfx.toFixed(1)),
      },
      null,
      2,
    );
  } catch (err) {
    smokeLogEl.textContent = `ERROR: ${err instanceof Error ? err.message : String(err)}`;
  } finally {
    smokeBtn.disabled = false;
  }
}

renderDiagnostics();
smokeBtn?.addEventListener('click', () => {
  void runTtsSmokeTest();
});
