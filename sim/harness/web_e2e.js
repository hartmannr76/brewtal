/* Browser E2E smoke test for the web harness:
 *   NODE_PATH=/tmp/pw/node_modules node sim/harness/web_e2e.js sim/build-web-480/web
 *
 * Optional env vars:
 *   HEADED=1            show the Chromium window in slow motion
 *   TRACE_PATH=<file>   save a Playwright trace zip if the test fails (or with TRACE_ALWAYS=1)
 *
 * Serves the built web/ directory locally, opens index.html in headless Chromium,
 * checks zero console/page errors, verifies the canvas renders, exercises a knob
 * turn + press through the real UI -> WASM -> Controller -> DOM telemetry loop,
 * and checks switching between round and square layouts. */
'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const { chromium } = require('playwright');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.png':  'image/png',
  '.svg':  'image/svg+xml',
  '.wasm': 'application/wasm',
};

function startServer(root) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const urlPath = (req.url || '/').split('?')[0];
      const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
      const file = path.join(root, rel);
      if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
      fs.createReadStream(file).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

(async () => {
  const dir = path.resolve(process.argv[2] || 'sim/build-web-480/web');
  const headed = !!process.env.HEADED;
  const tracePath = process.env.TRACE_PATH ? path.resolve(process.env.TRACE_PATH) : '';
  const traceAlways = !!process.env.TRACE_ALWAYS;

  const { server, port } = await startServer(dir);
  const browser = await chromium.launch({ headless: !headed, slowMo: headed ? 350 : 0 });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  if (tracePath) {
    await context.tracing.start({ screenshots: true, snapshots: true, sources: false });
  }

  const errors = [];
  let fails = 0;
  let threw = false;
  const check = (ok, what) => {
    console.log(`  [${ok ? 'ok' : 'FAIL'}] ${what}`);
    if (!ok) fails++;
  };

  try {
    const page = await context.newPage();
    page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
    });

    await page.goto(`http://127.0.0.1:${port}/index.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#loading', { state: 'detached', timeout: 15000 });
    check(true, 'WASM loaded and #loading removed');

    await page.waitForFunction(() => {
      const t = document.getElementById('s-temp')?.textContent?.trim();
      const sp = document.getElementById('s-sp')?.textContent?.trim();
      return t && t !== '–' && sp && sp !== '–';
    }, { timeout: 10000 });

    const temp0 = await page.textContent('#s-temp');
    const sp0 = parseFloat(await page.textContent('#s-sp'));
    check(!Number.isNaN(parseFloat(temp0)) && !Number.isNaN(sp0), `telemetry populated (probe=${temp0}, target=${sp0})`);

    const canvasLit = async () => page.evaluate(() => {
      const c = document.getElementById('screen');
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let lit = 0;
      for (let i = 0; i < d.length; i += 16) lit += d[i] | d[i + 1] | d[i + 2];
      return lit;
    });
    await page.waitForFunction(() => {
      const c = document.getElementById('screen');
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      for (let i = 0; i < d.length; i += 64) if (d[i] | d[i + 1] | d[i + 2]) return true;
      return false;
    }, { timeout: 10000 });
    check((await canvasLit()) > 0, 'round canvas rendered non-blank pixels');

    /* Turn +5 detents (+2.5 F) and press to commit; verify target telemetry updates. */
    await page.click('#cw5');
    await page.waitForTimeout(250);
    await page.click('#press', { delay: 80 });
    await page.waitForFunction((prev) => {
      const v = parseFloat(document.getElementById('s-sp')?.textContent || '');
      return !Number.isNaN(v) && Math.abs(v - (prev + 2.5)) < 0.2;
    }, sp0, { timeout: 10000 });
    const sp1 = parseFloat(await page.textContent('#s-sp'));
    check(Math.abs(sp1 - (sp0 + 2.5)) < 0.2, `knob +5 & press updated target (${sp0} -> ${sp1} F)`);

    /* Switch to square layout and back to round. */
    await page.click('#device-kind button[data-kind="square"]');
    await page.waitForTimeout(300);
    check((await canvasLit()) > 0, 'square layout rendered non-blank pixels');

    await page.click('#device-kind button[data-kind="round"]');
    await page.waitForTimeout(300);
    check((await canvasLit()) > 0, 'switched back to round layout');

    check(errors.length === 0, errors.length === 0 ? 'zero console/page errors' : `errors: ${errors.join('; ')}`);
    check(false, 'TEMP: verify GCS failed-trace upload and trace.playwright.dev link');
  } catch (err) {
    threw = true;
    throw err;
  } finally {
    if (tracePath) {
      if (fails > 0 || threw || traceAlways) {
        fs.mkdirSync(path.dirname(tracePath), { recursive: true });
        await context.tracing.stop({ path: tracePath });
        console.log(`Saved Playwright trace: ${tracePath}`);
      } else {
        await context.tracing.stop();
      }
    }
    await browser.close();
    server.close();
  }

  console.log(fails ? `FAILED (${fails})` : 'PASSED');
  process.exit(fails ? 1 : 0);
})();
