import { spawn } from 'node:child_process';
import { chromium } from 'playwright-core';

const PORT = 5173;
const BASE_PATH = '/voice-dialogue-browser-jp/';

function parseArgs() {
  const urlIdx = process.argv.indexOf('--url');
  const externalUrl = urlIdx !== -1 ? process.argv[urlIdx + 1] : undefined;
  const isPreview = process.argv.includes('--preview');
  return { externalUrl, isPreview };
}

async function waitForServer(url, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Server did not respond within ${timeoutMs}ms: ${url}`);
}

async function main() {
  const { externalUrl, isPreview } = parseArgs();
  const targetUrl = externalUrl ?? `http://127.0.0.1:${PORT}${BASE_PATH}test-harness.html`;

  let server = null;
  if (!externalUrl) {
    const viteArgs = isPreview
      ? ['./node_modules/vite/bin/vite.js', 'preview', '--host', '127.0.0.1', '--port', String(PORT), '--strictPort']
      : ['./node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(PORT), '--strictPort'];

    server = spawn(process.execPath, viteArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    server.stderr.on('data', (d) => process.stderr.write(d));
  }

  let browser;
  try {
    await waitForServer(targetUrl);
    browser = await chromium.launch({
      ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--autoplay-policy=no-user-gesture-required',
      ],
    });

    const page = await browser.newPage();
    if (externalUrl) {
      await page.setExtraHTTPHeaders({ 'ngrok-skip-browser-warning': '1' });
    }

    const fatalRequests = [];
    page.on('requestfailed', (req) => {
      const failure = req.failure()?.errorText ?? 'unknown';
      console.error(`[browser:requestfailed] ${req.url()} -> ${failure}`);
      if (req.isNavigationRequest()) {
        fatalRequests.push(`${req.url()} (${failure})`);
      }
    });
    page.on('console', (msg) => {
      console.log(`[browser:${msg.type()}] ${msg.text()}`);
    });
    page.on('pageerror', (err) => {
      console.error(`[browser:pageerror] ${err.message}`);
    });

    const resp = await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    if (!resp || !resp.ok() || fatalRequests.length > 0) {
      throw new Error(
        `Failed to load ${targetUrl}: status=${resp?.status() ?? 'none'}, fatal=${fatalRequests.join('; ')}`,
      );
    }

    await page.waitForFunction(() => Boolean(window.__BENCH_RESULT__), null, {
      timeout: 180_000,
    });

    const result = await page.evaluate(() => window.__BENCH_RESULT__);
    console.log('\n=== BROWSER E2E RESULT ===');
    console.log(JSON.stringify(result, null, 2));

    if (!result || result.status !== 'ok' || result.errors.length > 0 || !result.assertions?.passed) {
      process.exitCode = 1;
    }
  } finally {
    if (browser) await browser.close();
    if (server && server.pid) {
      try {
        process.kill(-server.pid, 'SIGTERM');
      } catch {
        server.kill('SIGTERM');
      }
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
