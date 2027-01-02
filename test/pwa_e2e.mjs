/* Browser E2E test for the BrewDial PWA:
 *   NODE_PATH=/tmp/pw/node_modules node test/pwa_e2e.mjs [pwa]
 *
 * Optional env vars:
 *   HEADED=1            show the Chromium window in slow motion
 *   TRACE_PATH=<file>   save a Playwright trace zip if the test fails (or with TRACE_ALWAYS=1)
 *
 * Serves pwa/ locally on an ephemeral localhost port (zero external dependencies beyond
 * playwright) and verifies:
 *   1. Mobile phone viewport (390x844, dark, touch) on index.html:
 *      - zero console errors, zero page errors, zero HTTP >= 400 / 404 responses
 *      - manifest.json fetches 200 with valid icons; sw.js registers cleanly
 *      - empty state renders cleanly -> "Try Demo" activates demo-0001
 *      - dial SVG renders & updates, -/+ buttons adjust target temperature
 *      - units toggle F <-> C updates displayed values
 *      - header board switcher popover opens/closes
 *      - Add/Edit Board <dialog> opens, validates ID & optional pairing key, closes on Cancel
 *        & backdrop click, saves a custom board with key, switches boards, renames (preserving key),
 *        and removes a board
 *      - Share Board QR <dialog> opens from Settings, renders crisp QR canvas without exposing
 *        raw secret key, and closes cleanly on Done & backdrop click
 *      - Fragment pairing import (#id=...&k=...) saves board & key to localStorage and scrubs
 *        location.hash immediately
 *      - Visibility lifecycle (visibilitychange hidden -> visible) disconnects & reconnects cleanly
 *      - Dial, All Boards, and Settings tabs have no horizontal overflow
 *   2. Desktop viewport (1280x800, dark) on setup.html:
 *      - zero console errors, zero page errors, zero 404s
 *      - USB connect card renders cleanly with no horizontal overflow
 *      - #btnRotateKey exists in #cardReady; redactSerialLine redacts pass, key, and k= secrets
 *      - qr.js renders crisp, non-blank QR canvases for legacy and M2 fragment pairing URLs
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function loadPlaywright() {
  const require = createRequire(import.meta.url);
  try {
    return require('playwright');
  } catch (err) {
    const dirs = (process.env.NODE_PATH || '').split(path.delimiter).filter(Boolean);
    for (const dir of dirs) {
      const candidate = path.join(dir, 'playwright');
      if (fs.existsSync(candidate)) return require(candidate);
    }
    throw err;
  }
}

const { chromium } = loadPlaywright();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.bin': 'application/octet-stream',
  '.txt': 'text/plain; charset=utf-8',
};

function buildMockFirmwareFixtures() {
  const virtualFiles = new Map();
  const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

  const makePart = (relPath, offset, size, seedByte) => {
    const buf = Buffer.alloc(size);
    for (let i = 0; i < size; i++) buf[i] = (seedByte + i * 17) & 0xff;
    virtualFiles.set(`firmware/${relPath}`, {
      contentType: 'application/octet-stream',
      body: buf,
    });
    return { path: relPath, offset, size, sha256: sha256(buf) };
  };

  const variants = [
    {
      id: 'demo',
      env: 'controller_devkit_webrtc',
      name: 'Demo (Simulated Fermenter)',
      description: 'No probe required — simulates a fermenter for testing the PWA.',
      parts: [
        makePart('demo/bootloader.bin', 0x0, 256, 0x11),
        makePart('demo/partitions.bin', 0x8000, 128, 0x22),
        makePart('demo/boot_app0.bin', 0xe000, 128, 0x33),
        makePart('demo/firmware.bin', 0x10000, 4096, 0x44),
      ],
    },
    {
      id: 'ds18b20',
      env: 'controller_devkit_webrtc_ds18b20',
      name: 'DS18B20 1-Wire Probe',
      description: 'Real DS18B20 waterproof 1-Wire probe + heat/cool relays over WebRTC.',
      parts: [
        makePart('ds18b20/bootloader.bin', 0x0, 256, 0x51),
        makePart('ds18b20/partitions.bin', 0x8000, 128, 0x52),
        makePart('ds18b20/boot_app0.bin', 0xe000, 128, 0x53),
        makePart('ds18b20/firmware.bin', 0x10000, 4096, 0x54),
      ],
    },
    {
      id: 'pt100',
      env: 'controller_devkit_webrtc_pt100',
      name: 'MAX31865 PT100 RTD',
      description: 'Real MAX31865 SPI PT100 RTD probe + heat/cool relays over WebRTC.',
      parts: [
        makePart('pt100/bootloader.bin', 0x0, 256, 0x61),
        makePart('pt100/partitions.bin', 0x8000, 128, 0x62),
        makePart('pt100/boot_app0.bin', 0xe000, 128, 0x63),
        makePart('pt100/firmware.bin', 0x10000, 4096, 0x64),
      ],
    },
  ];

  const manifest = {
    schema: 1,
    chipFamily: 'ESP32-S3',
    version: '0.1.0',
    commit: '7cdb82b',
    builtAt: '2027-01-01T20:00:00Z',
    flashMode: 'dio',
    flashFreq: '80m',
    flashSize: '8MB',
    variants,
  };

  virtualFiles.set('firmware/manifest.json', {
    contentType: 'application/json; charset=utf-8',
    body: Buffer.from(JSON.stringify(manifest, null, 2)),
  });

  // Corrupted binary (same size as demo/firmware.bin, flipped byte) for SHA-256 rejection test
  const badBuf = Buffer.from(virtualFiles.get('firmware/demo/firmware.bin').body);
  badBuf[0] ^= 0xff;
  virtualFiles.set('firmware-corrupt/demo/firmware.bin', {
    contentType: 'application/octet-stream',
    body: badBuf,
  });

  return { virtualFiles, manifest };
}

function startServer(rootDir, virtualFiles = new Map()) {
  const root = path.resolve(rootDir);
  const notFoundPaths = [];
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const rawPath = (req.url || '/').split('?')[0];
      let rel;
      try {
        rel = decodeURIComponent(rawPath);
      } catch {
        res.writeHead(400);
        res.end('bad request');
        return;
      }
      if (rel === '/' || rel === '') rel = 'index.html';
      else rel = rel.replace(/^\/+/, '');

      if (virtualFiles.has(rel)) {
        const entry = virtualFiles.get(rel);
        res.writeHead(200, {
          'Content-Type': entry.contentType,
          'Cache-Control': 'no-store',
        });
        res.end(entry.body);
        return;
      }

      let file = path.resolve(root, rel);
      if (file !== root && !file.startsWith(root + path.sep)) {
        notFoundPaths.push(rawPath);
        res.writeHead(404);
        res.end('not found');
        return;
      }
      if (fs.existsSync(file) && fs.statSync(file).isDirectory()) {
        file = path.join(file, 'index.html');
      }
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        notFoundPaths.push(rawPath);
        res.writeHead(404);
        res.end('not found');
        return;
      }
      const ext = path.extname(file).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      fs.createReadStream(file).pipe(res);
    });
    server.on('error', reject);
    server.listen(0, 'localhost', () => {
      const addr = server.address();
      resolve({ server, port: addr.port, notFoundPaths });
    });
  });
}

async function mockMqttWebSocket(page) {
  if (typeof page.routeWebSocket !== 'function') return;
  await page.routeWebSocket(/\/mqtt/i, (ws) => {
    ws.onMessage((msg) => {
      const buf = Buffer.isBuffer(msg) ? msg : Buffer.from(msg);
      if (buf.length < 2) return;
      const pktType = buf[0] >> 4;
      if (pktType === 1) {
        // MQTT CONNECT -> CONNACK (accepted)
        ws.send(Buffer.from([0x20, 0x02, 0x00, 0x00]));
      } else if (pktType === 8 && buf.length >= 4) {
        // MQTT SUBSCRIBE -> SUBACK (QoS 0 granted)
        ws.send(Buffer.from([0x90, 0x03, buf[2], buf[3], 0x00]));
      } else if (pktType === 12) {
        // MQTT PINGREQ -> PINGRESP
        ws.send(Buffer.from([0xd0, 0x00]));
      }
    });
  });
}

async function hasNoHorizontalOverflow(page) {
  return page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
    ok: document.documentElement.scrollWidth <= window.innerWidth,
  }));
}

async function isPopoverOpen(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return false;
    try {
      if (el.matches(':popover-open')) return true;
    } catch { /* fallback below */ }
    return !el.classList.contains('hidden') && el.offsetParent !== null;
  }, selector);
}

async function inspectQrCanvas(page, canvasSelector, expectedUrl) {
  return page.evaluate(async ({ sel, url }) => {
    const { encodeQr } = await import('./js/qr.js');
    const { size } = encodeQr(url);
    const canvas = document.querySelector(sel);
    if (!canvas) return { exists: false };

    const ctx = canvas.getContext('2d');
    const { width, height } = canvas;
    const img = ctx.getImageData(0, 0, width, height).data;

    let dark = 0;
    let light = 0;
    let other = 0;
    for (let i = 0; i < img.length; i += 4) {
      const r = img[i];
      const g = img[i + 1];
      const b = img[i + 2];
      const a = img[i + 3];
      if (a < 250) { other++; continue; }
      if (r > 240 && g > 240 && b > 240) light++;
      else if (r < 30 && g < 30 && b < 30) dark++;
      else other++;
    }

    const quiet = 4;
    const total = size + quiet * 2;
    const scale = Math.round(width / total);
    const isDarkAtMod = (mr, mc) => {
      const px = Math.floor((mc + 0.5) * scale);
      const py = Math.floor((mr + 0.5) * scale);
      const idx = (py * width + px) * 4;
      return img[idx] < 30 && img[idx + 1] < 30 && img[idx + 2] < 30;
    };

    // Top-left quiet zone is light; finder outer ring (0,0) dark, inner ring (1,1) light, core (2,2) dark
    const finderOk =
      width === total * scale &&
      !isDarkAtMod(0, 0) &&
      isDarkAtMod(quiet, quiet) &&
      !isDarkAtMod(quiet + 1, quiet + 1) &&
      isDarkAtMod(quiet + 2, quiet + 2) &&
      isDarkAtMod(quiet, quiet + size - 1) &&
      isDarkAtMod(quiet + size - 1, quiet);

    return {
      exists: true,
      width,
      height,
      size,
      scale,
      darkRatio: dark / (width * height),
      lightRatio: light / (width * height),
      crispBinary: other === 0,
      finderOk,
    };
  }, { sel: canvasSelector, url: expectedUrl });
}

const TEST_KEY_1 = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE';
const TEST_KEY_2 = 'ZyXwVuTsRqPoNmLkJiHgFeDcBa9876543210_-ZyXwV';

async function run() {
  const dir = path.resolve(process.argv[2] || path.join(__dirname, '..', 'pwa'));
  const headed = Boolean(process.env.HEADED);
  const tracePath = process.env.TRACE_PATH ? path.resolve(process.env.TRACE_PATH) : '';
  const traceAlways = Boolean(process.env.TRACE_ALWAYS);

  if (!fs.existsSync(path.join(dir, 'index.html'))) {
    console.error(`PWA directory does not contain index.html: ${dir}`);
    process.exit(1);
  }

  const { virtualFiles, manifest: mockFwManifest } = buildMockFirmwareFixtures();
  const { server, port, notFoundPaths } = await startServer(dir, virtualFiles);
  const baseUrl = `http://localhost:${port}`;
  const browser = await chromium.launch({ headless: !headed, slowMo: headed ? 250 : 0 });

  let fails = 0;
  let threw = false;
  const check = (ok, what) => {
    console.log(`  [${ok ? 'ok' : 'FAIL'}] ${what}`);
    if (!ok) fails++;
  };

  let mobileCtx = null;
  let desktopCtx = null;

  try {
    /* ========================================================================
     * 1. MOBILE VIEWPORT (390x844, isMobile, hasTouch, dark) -> index.html
     * ======================================================================== */
    console.log(`Mobile E2E (${baseUrl}/index.html @ 390x844 dark):`);
    mobileCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      colorScheme: 'dark',
    });
    if (tracePath) {
      await mobileCtx.tracing.start({ screenshots: true, snapshots: true, sources: false });
    }

    const page = await mobileCtx.newPage();
    const mobileErrors = [];
    const mobileBadResponses = [];
    page.on('pageerror', (err) => mobileErrors.push(`pageerror: ${err.message}`));
    page.on('console', (msg) => {
      if (msg.type() === 'error') mobileErrors.push(`console.error: ${msg.text()}`);
    });
    page.on('response', (res) => {
      if (res.status() >= 400) mobileBadResponses.push(`${res.status()} ${res.url()}`);
    });

    await mockMqttWebSocket(page);
    await page.goto(`${baseUrl}/index.html`, { waitUntil: 'networkidle' });

    // Manifest + icons check (200 OK & valid JSON)
    const manifestInfo = await page.evaluate(async () => {
      const res = await fetch('./manifest.json');
      if (!res.ok) return { status: res.status, valid: false, icons: [] };
      const json = await res.json();
      const iconResults = [];
      for (const icon of json.icons || []) {
        const ir = await fetch(icon.src);
        const buf = await ir.arrayBuffer();
        iconResults.push({ src: icon.src, status: ir.status, bytes: buf.byteLength, type: ir.headers.get('content-type') || '' });
      }
      return {
        status: res.status,
        valid: Boolean(json.name && json.short_name && json.start_url && Array.isArray(json.icons) && json.icons.length > 0),
        icons: iconResults,
      };
    });
    check(manifestInfo.status === 200 && manifestInfo.valid, `manifest.json fetched 200 with valid fields (${manifestInfo.icons.length} icons)`);
    check(
      manifestInfo.icons.length > 0 && manifestInfo.icons.every((i) => i.status === 200 && i.bytes > 0),
      `all manifest icons fetched 200 non-empty (${manifestInfo.icons.map((i) => `${i.src}:${i.status}/${i.bytes}B`).join(', ')})`
    );

    // Service Worker registration check
    const swStatus = await page.evaluate(async () => {
      if (!('serviceWorker' in navigator)) return { supported: false, registered: false };
      const ready = await Promise.race([
        navigator.serviceWorker.ready.then((reg) => ({
          supported: true,
          registered: true,
          scope: reg.scope,
          scriptURL: (reg.active || reg.waiting || reg.installing)?.scriptURL || '',
        })),
        new Promise((r) => setTimeout(() => r({ supported: true, registered: false, timeout: true }), 5000)),
      ]);
      return ready;
    });
    check(
      swStatus.registered && swStatus.scriptURL.endsWith('/sw.js'),
      `sw.js registered cleanly (${swStatus.scriptURL || 'failed'})`
    );

    // Empty state verification
    const emptyVisible = await page.isVisible('#dialEmpty');
    const liveHidden = await page.isHidden('#dialLive');
    check(emptyVisible && liveHidden, 'empty state renders cleanly on fresh load');
    const ovEmpty = await hasNoHorizontalOverflow(page);
    check(ovEmpty.ok, `empty state has no horizontal overflow (${ovEmpty.scrollWidth} <= ${ovEmpty.innerWidth})`);

    // Activate Demo ("Try Demo")
    await page.click('#btnEmptyDemo');
    await page.waitForSelector('#dialLive:not(.hidden)', { timeout: 5000 });
    await page.waitForFunction(() => !document.getElementById('btnPlus')?.disabled, { timeout: 5000 });

    const activeAfterDemo = await page.evaluate(() => localStorage.getItem('brewdial.pwa.active.v1'));
    const statusText = (await page.textContent('#statusText'))?.trim() || '';
    const pillClass = (await page.getAttribute('#statusPill', 'class')) || '';
    check(activeAfterDemo === 'demo-0001', `Try Demo activated demo-0001 (active=${activeAfterDemo})`);
    check(pillClass.includes('ok'), `status pill shows connected state ("${statusText}")`);

    // Dial SVG renders and updates
    const dial0 = await page.evaluate(() => {
      const svg = document.querySelector('#dialHero svg.dial-svg');
      return {
        exists: Boolean(svg),
        aria: svg?.getAttribute('aria-label') || '',
        text: svg?.textContent?.replace(/\s+/g, ' ').trim() || '',
        paths: svg ? svg.querySelectorAll('path').length : 0,
        circles: svg ? svg.querySelectorAll('circle').length : 0,
      };
    });
    check(
      dial0.exists && dial0.paths >= 1 && dial0.circles >= 1 && /\d+\.\d°/.test(dial0.text),
      `dial SVG rendered live temperature (${dial0.text})`
    );

    // Target temperature -/+ buttons adjust setpoint & update dial SVG
    const target0Text = (await page.textContent('#targetVal'))?.trim() || '';
    const target0 = parseFloat(target0Text);
    check(!Number.isNaN(target0) && target0Text.endsWith('°F'), `initial target displayed in °F (${target0Text})`);

    await page.click('#btnPlus');
    const targetPlusText = (await page.textContent('#targetVal'))?.trim() || '';
    const targetPlus = parseFloat(targetPlusText);
    const dialAfterPlus = await page.getAttribute('#dialHero svg.dial-svg', 'aria-label');
    check(
      Math.abs(targetPlus - (target0 + 0.5)) < 0.05,
      `+ button increased target (${target0Text} -> ${targetPlusText})`
    );
    check(
      dialAfterPlus !== dial0.aria && dialAfterPlus.includes(targetPlus.toFixed(1)),
      `dial SVG updated after + tap ("${dialAfterPlus}")`
    );

    await page.click('#btnMinus');
    await page.click('#btnMinus');
    const targetMinusText = (await page.textContent('#targetVal'))?.trim() || '';
    const targetMinus = parseFloat(targetMinusText);
    check(
      Math.abs(targetMinus - (targetPlus - 1.0)) < 0.05,
      `- button decreased target (${targetPlusText} -> ${targetMinusText})`
    );

    const ovDial = await hasNoHorizontalOverflow(page);
    check(ovDial.ok, `Dial tab has no horizontal overflow (${ovDial.scrollWidth} <= ${ovDial.innerWidth})`);

    // Units toggle °F <-> °C in Settings tab
    await page.click('button.nav-tab[data-view="settings"]');
    await page.waitForSelector('#viewSettings:not(.hidden)', { timeout: 5000 });
    const ovSettings = await hasNoHorizontalOverflow(page);
    check(ovSettings.ok, `Settings tab has no horizontal overflow (${ovSettings.scrollWidth} <= ${ovSettings.innerWidth})`);

    const unitsBefore = (await page.textContent('#btnUnits'))?.trim() || '';
    await page.click('#btnUnits');
    const unitsAfterC = (await page.textContent('#btnUnits'))?.trim() || '';
    check(unitsBefore.includes('°F') && unitsAfterC.includes('°C'), `units button toggled (${unitsBefore} -> ${unitsAfterC})`);

    await page.click('button.nav-tab[data-view="dial"]');
    await page.waitForSelector('#viewDial:not(.hidden)', { timeout: 5000 });
    const targetCText = (await page.textContent('#targetVal'))?.trim() || '';
    const expectedC = ((targetMinus - 32) * 5 / 9).toFixed(1);
    const dialCText = (await page.textContent('#dialHero svg.dial-svg'))?.replace(/\s+/g, ' ').trim() || '';
    check(
      targetCText === `${expectedC}°C`,
      `target readout converted to °C (${targetMinusText} -> ${targetCText}, expected ${expectedC}°C)`
    );
    check(dialCText.includes(`${expectedC}°`), `dial SVG reflects °C value (${dialCText})`);

    // Toggle back to °F
    await page.click('button.nav-tab[data-view="settings"]');
    await page.click('#btnUnits');
    await page.click('button.nav-tab[data-view="dial"]');
    const targetBackF = (await page.textContent('#targetVal'))?.trim() || '';
    check(targetBackF === targetMinusText, `units toggled back to °F (${targetBackF})`);

    // M3 Dial parity: batch/day pill, 12h auto-scaled history chart, Ferment | Cold Crash | Pause
    const batchPill0 = (await page.textContent('#batchPill'))?.trim() || '';
    check(batchPill0.includes('Day 3') && batchPill0.includes('West Coast IPA'), `batch/day pill shows Demo batch ("${batchPill0}")`);

    const histInfo = await page.evaluate(() => {
      const svg = document.querySelector('#sparkWrap svg.spark-svg');
      const meta = document.getElementById('sparkMeta')?.textContent?.trim() || '';
      return {
        exists: Boolean(svg),
        polylinePts: svg?.querySelector('polyline')?.getAttribute('points')?.trim().split(/\s+/).length || 0,
        yLabels: svg ? svg.querySelectorAll('text').length : 0,
        meta,
      };
    });
    check(
      histInfo.exists && histInfo.polylinePts >= 72 && histInfo.yLabels >= 2 && histInfo.meta.includes('12.0 h'),
      `12h history chart rendered (${histInfo.polylinePts} pts, ${histInfo.yLabels} Y labels, "${histInfo.meta}")`
    );

    await page.click('#btnModeCrash');
    const crashState = await page.evaluate(() => ({
      vs: document.body.dataset.vs,
      crashPressed: document.getElementById('btnModeCrash')?.getAttribute('aria-pressed'),
      target: document.getElementById('targetVal')?.textContent?.trim() || '',
    }));
    check(
      crashState.vs === 'crash' && crashState.crashPressed === 'true' && crashState.target === '34.0°F',
      `Cold Crash mode activated (vs=${crashState.vs}, target=${crashState.target})`
    );

    await page.click('#btnModePause');
    const pauseState = await page.evaluate(() => ({
      vs: document.body.dataset.vs,
      pausePressed: document.getElementById('btnModePause')?.getAttribute('aria-pressed'),
      dialText: document.querySelector('#dialHero svg.dial-svg')?.textContent?.replace(/\s+/g, ' ').trim() || '',
    }));
    check(
      pauseState.vs === 'pause' && pauseState.pausePressed === 'true' && pauseState.dialText.includes('PAUSED'),
      `Pause mode activated (vs=${pauseState.vs})`
    );

    await page.click('#btnModeFerment');
    const fermPressed = await page.getAttribute('#btnModeFerment', 'aria-pressed');
    check(fermPressed === 'true', 'Ferment mode resumed cleanly');

    // M3 Schedule tab: Constant/Schedule toggle, step add/edit/remove, batch & clock
    await page.click('button.nav-tab[data-view="schedule"]');
    await page.waitForSelector('#viewSchedule:not(.hidden)', { timeout: 5000 });
    const ovSchedule = await hasNoHorizontalOverflow(page);
    check(ovSchedule.ok, `Schedule tab has no horizontal overflow (${ovSchedule.scrollWidth} <= ${ovSchedule.innerWidth})`);

    const sched0 = await page.evaluate(() => ({
      countText: document.getElementById('stepsCountLabel')?.textContent?.trim() || '',
      cards: document.querySelectorAll('#stepList .step-card').length,
      activeCards: document.querySelectorAll('#stepList .step-card[aria-current="step"]').length,
      schedPressed: document.getElementById('btnProfileSchedule')?.getAttribute('aria-pressed'),
    }));
    check(
      sched0.cards === 3 && sched0.activeCards === 1 && sched0.schedPressed === 'true',
      `Schedule tab loaded 3 demo steps with active step highlight (${sched0.countText})`
    );

    await page.click('#btnProfileConstant');
    const constPressed = await page.getAttribute('#btnProfileConstant', 'aria-pressed');
    check(constPressed === 'true', 'Profile toggled to Constant');
    await page.click('#btnProfileSchedule');
    const schedPressedAgain = await page.getAttribute('#btnProfileSchedule', 'aria-pressed');
    check(schedPressedAgain === 'true', 'Profile toggled back to Schedule');

    // Add a 4th step via #stepDialog, then remove it
    await page.click('#btnAddStep');
    const stepDlgOpen = await page.evaluate(() => document.getElementById('stepDialog')?.open === true);
    check(stepDlgOpen, 'Add Step <dialog> opened cleanly');
    await page.fill('#inStepTemp', '36.0');
    await page.fill('#inStepRamp', '6');
    await page.fill('#inStepHold', '24');
    await page.click('#stepForm button[type="submit"]');
    const afterAddStep = await page.evaluate(() => ({
      open: document.getElementById('stepDialog')?.open === true,
      cards: document.querySelectorAll('#stepList .step-card').length,
      lastText: document.querySelector('#stepList .step-card:last-child')?.textContent?.replace(/\s+/g, ' ').trim() || '',
    }));
    check(
      !afterAddStep.open && afterAddStep.cards === 4 && afterAddStep.lastText.includes('36.0°F') && afterAddStep.lastText.includes('Hold 24 h'),
      `Added 4th schedule step ("${afterAddStep.lastText}")`
    );

    await page.click('#stepList .step-card:last-child button[aria-label="Remove step 4"]');
    const cardsAfterDel = await page.locator('#stepList .step-card').count();
    check(cardsAfterDel === 3, `Removed 4th schedule step (count=${cardsAfterDel})`);

    // Batch name + Start Day 1 + Sync Clock
    await page.fill('#inBatchName', 'Czech Pilsner');
    await page.click('#btnSaveBatch');
    await page.click('#btnStartDay1');
    await page.click('#btnSyncClock');
    const batchAfter = await page.evaluate(() => ({
      current: document.getElementById('batchCurrent')?.textContent?.trim() || '',
      day: document.getElementById('schedDayMeta')?.textContent?.trim() || '',
      feedback: document.getElementById('batchFeedback')?.textContent?.trim() || '',
    }));
    check(
      batchAfter.current === 'Czech Pilsner' && batchAfter.day === 'Day 1' && batchAfter.feedback.includes('clock synced'),
      `Batch/Day/Clock updated ("${batchAfter.current}", "${batchAfter.day}")`
    );

    // M3 Settings tab: Controller Tuning + Factory Reset confirmation dialog
    await page.click('button.nav-tab[data-view="settings"]');
    await page.waitForSelector('#viewSettings:not(.hidden)', { timeout: 5000 });
    await page.fill('#inHeatDiff', '1.0');
    await page.fill('#inCoolDiff', '1.2');
    await page.fill('#inHeatDelay', '120');
    await page.fill('#inCoolDelay', '240');
    await page.fill('#inCrashDefault', '33.0');
    await page.click('#btnSaveTuning');
    const tuningSaved = await page.evaluate(() => ({
      feedback: document.getElementById('tuningFeedback')?.textContent?.trim() || '',
      coolDelay: document.getElementById('inCoolDelay')?.value || '',
      crashDef: document.getElementById('inCrashDefault')?.value || '',
    }));
    check(
      tuningSaved.feedback.includes('saved') && tuningSaved.coolDelay === '240' && tuningSaved.crashDef === '33.0',
      `Controller tuning saved (${tuningSaved.feedback}, coolDelay=${tuningSaved.coolDelay}s)`
    );

    // Factory Reset modal: verify message, cancel once, then confirm
    await page.click('#btnFactoryReset');
    const resetDlgInfo = await page.evaluate(() => {
      const dlg = document.getElementById('resetDialog');
      return {
        open: dlg?.open === true,
        mentionsWifiKey: (dlg?.textContent || '').includes('Wi-Fi') && (dlg?.textContent || '').includes('pairing key'),
      };
    });
    check(resetDlgInfo.open && resetDlgInfo.mentionsWifiKey, 'Factory Reset <dialog> opened and notes Wi-Fi & pairing key stay intact');
    await page.click('#btnCancelReset');
    const resetCancelled = await page.evaluate(() => document.getElementById('resetDialog')?.open === false);
    check(resetCancelled, 'Factory Reset <dialog> closes cleanly on Cancel');

    await page.click('#btnFactoryReset');
    await page.click('#btnConfirmReset');
    const afterReset = await page.evaluate(() => ({
      open: document.getElementById('resetDialog')?.open === false,
      feedback: document.getElementById('resetFeedback')?.textContent?.trim() || '',
      coolDelay: document.getElementById('inCoolDelay')?.value || '',
    }));
    check(
      afterReset.open && afterReset.feedback.includes('factory defaults') && afterReset.coolDelay === '180',
      `Factory Reset confirmed and restored defaults ("${afterReset.feedback}")`
    );

    await page.click('button.nav-tab[data-view="schedule"]');
    const stepsAfterReset = (await page.textContent('#stepsCountLabel'))?.trim() || '';
    const batchAfterReset = (await page.textContent('#batchCurrent'))?.trim() || '';
    check(
      stepsAfterReset === '0 of 8 steps' && batchAfterReset === 'Manual',
      `Factory Reset cleared schedule & batch (${stepsAfterReset}, batch="${batchAfterReset}")`
    );

    await page.click('button.nav-tab[data-view="dial"]');
    await page.waitForSelector('#viewDial:not(.hidden)', { timeout: 5000 });

    // Header board switcher popover opens & closes
    await page.click('#switcherBtn');
    const popOpened = await isPopoverOpen(page, '#switcherPopover');
    const popText = (await page.textContent('#switcherList')) || '';
    check(popOpened && popText.includes('Demo Fermenter'), 'header switcher popover opens and lists Demo Fermenter');

    await page.keyboard.press('Escape');
    const popClosedEsc = !(await isPopoverOpen(page, '#switcherPopover'));
    check(popClosedEsc, 'header switcher popover closes cleanly');

    // Add Board <dialog>: opens from popover, validates empty submit, closes on Cancel
    await page.click('#switcherBtn');
    await page.click('#btnPopoverAdd');
    const dialogOpen1 = await page.evaluate(() => document.getElementById('addDialog')?.open === true);
    const popClosedOnDialog = !(await isPopoverOpen(page, '#switcherPopover'));
    check(dialogOpen1 && popClosedOnDialog, 'Add Board <dialog> opens from switcher and closes popover');

    // Validation: empty board ID and invalid pattern must keep dialog open
    await page.fill('#inBoardId', '');
    await page.click('#addForm button[type="submit"]');
    const validationState = await page.evaluate(() => ({
      open: document.getElementById('addDialog')?.open === true,
      valueMissing: document.getElementById('inBoardId')?.validity?.valueMissing === true,
    }));
    check(validationState.open && validationState.valueMissing, 'Add Board <dialog> validates required Board ID');

    await page.fill('#inBoardId', 'bad id!');
    await page.click('#addForm button[type="submit"]');
    const patternState = await page.evaluate(() => ({
      open: document.getElementById('addDialog')?.open === true,
      patternMismatch: document.getElementById('inBoardId')?.validity?.patternMismatch === true,
    }));
    check(patternState.open && patternState.patternMismatch, 'Add Board <dialog> rejects invalid Board ID pattern');

    // Close on Cancel button
    await page.click('#btnCancelAdd');
    const dialogClosedCancel = await page.evaluate(() => document.getElementById('addDialog')?.open === false);
    check(dialogClosedCancel, 'Add Board <dialog> closes cleanly on Cancel');

    // Open from All Boards tab & close on backdrop click
    await page.click('button.nav-tab[data-view="all"]');
    await page.waitForSelector('#viewAll:not(.hidden)', { timeout: 5000 });
    const ovAll = await hasNoHorizontalOverflow(page);
    check(ovAll.ok, `All Boards tab has no horizontal overflow (${ovAll.scrollWidth} <= ${ovAll.innerWidth})`);

    await page.click('#btnAllAdd');
    const dialogOpen2 = await page.evaluate(() => document.getElementById('addDialog')?.open === true);
    check(dialogOpen2, 'Add Board <dialog> opens from All Boards tab');

    // Click backdrop outside the dialog box (top-left corner of viewport)
    await page.mouse.click(4, 4);
    const dialogClosedBackdrop = await page.evaluate(() => document.getElementById('addDialog')?.open === false);
    check(dialogClosedBackdrop, 'Add Board <dialog> closes cleanly on backdrop click');

    // Save a custom board with optional pairing key (#inBoardKey)
    await page.click('#btnAllAdd');
    await page.fill('#inBoardId', 'bd-test1234');
    await page.fill('#inBoardName', 'Conical IPA');
    await page.fill('#inBoardKey', 'too-short');
    await page.click('#addForm button[type="submit"]');
    const badKeyState = await page.evaluate(() => ({
      open: document.getElementById('addDialog')?.open === true,
      errVisible: !document.getElementById('addErr')?.classList.contains('hidden'),
      errText: document.getElementById('addErr')?.textContent?.trim() || '',
    }));
    check(
      badKeyState.open && badKeyState.errVisible && badKeyState.errText.includes('43'),
      `Add Board <dialog> rejects invalid #inBoardKey ("${badKeyState.errText}")`
    );

    await page.fill('#inBoardKey', TEST_KEY_1);
    await page.click('#addForm button[type="submit"]');
    const afterAdd = await page.evaluate(() => {
      const boards = JSON.parse(localStorage.getItem('brewdial.pwa.boards.v1') || '[]');
      const rec = boards.find((b) => b.id === 'bd-test1234');
      return {
        dialogOpen: document.getElementById('addDialog')?.open === true,
        keyCleared: document.getElementById('inBoardKey')?.value === '',
        storedKey: rec?.key || '',
        switcher: document.getElementById('switcherName')?.textContent?.trim(),
        count: document.getElementById('allCount')?.textContent?.trim(),
        active: localStorage.getItem('brewdial.pwa.active.v1'),
      };
    });
    check(
      !afterAdd.dialogOpen && afterAdd.switcher === 'Conical IPA' && afterAdd.active === 'bd-test1234' && afterAdd.count === 'Boards (2)',
      `saved custom board bd-test1234 (switcher="${afterAdd.switcher}", ${afterAdd.count})`
    );
    check(
      afterAdd.storedKey === TEST_KEY_1 && afterAdd.keyCleared,
      'Add Board <dialog> saved 43-char #inBoardKey to localStorage and cleared input'
    );

    // Switch back to Demo via header switcher popover
    await page.click('#switcherBtn');
    await page.locator('#switcherList button.switcher-item', { hasText: 'Demo Fermenter' }).click();
    await page.waitForFunction(() => document.getElementById('switcherName')?.textContent?.trim() === 'Demo Fermenter', { timeout: 5000 });
    check(true, 'switched active board back to Demo Fermenter via header popover');

    // Switch back to custom board via All Boards tab
    await page.click('button.nav-tab[data-view="all"]');
    const ovAll2 = await hasNoHorizontalOverflow(page);
    check(ovAll2.ok, `All Boards tab with 2 boards has no horizontal overflow (${ovAll2.scrollWidth} <= ${ovAll2.innerWidth})`);
    await page.locator('#allList button.board-card', { hasText: 'Conical IPA' }).click();
    await page.waitForFunction(() => document.getElementById('switcherName')?.textContent?.trim() === 'Conical IPA', { timeout: 5000 });
    check(true, 'switched to Conical IPA via All Boards tab');

    // Rename custom board from Settings (leaving #inBoardKey blank must preserve stored key)
    await page.click('button.nav-tab[data-view="settings"]');
    await page.click('#btnRenameCur');
    const renameDialogState = await page.evaluate(() => ({
      open: document.getElementById('addDialog')?.open === true,
      readOnly: document.getElementById('inBoardId')?.readOnly === true,
      idVal: document.getElementById('inBoardId')?.value,
      keyBlank: document.getElementById('inBoardKey')?.value === '',
    }));
    check(
      renameDialogState.open && renameDialogState.readOnly && renameDialogState.idVal === 'bd-test1234' && renameDialogState.keyBlank,
      'Rename dialog opens with readonly Board ID and empty key field'
    );
    await page.fill('#inBoardName', 'Conical Lager');
    await page.click('#addForm button[type="submit"]');
    const switcherAfterRename = (await page.textContent('#switcherName'))?.trim();
    await page.click('button.nav-tab[data-view="settings"]');
    const curLabelAfterRename = (await page.textContent('#curBoardLabel'))?.trim() || '';
    const keyAfterRename = await page.evaluate(() => {
      const boards = JSON.parse(localStorage.getItem('brewdial.pwa.boards.v1') || '[]');
      return boards.find((b) => b.id === 'bd-test1234')?.key || '';
    });
    check(
      switcherAfterRename === 'Conical Lager' && curLabelAfterRename.includes('Conical Lager'),
      `renamed board cleanly ("${curLabelAfterRename}")`
    );
    check(
      keyAfterRename === TEST_KEY_1,
      'renaming existing board preserved stored pairing key'
    );

    // Share Board QR modal (#btnShareQr -> #shareDialog)
    const shareBtnReady = await page.evaluate(() => {
      const btn = document.getElementById('btnShareQr');
      return Boolean(btn && !btn.classList.contains('hidden') && !btn.disabled);
    });
    check(shareBtnReady, 'Share Board QR button is visible and enabled for keyed board');

    await page.click('#btnShareQr');
    const shareOpenState = await page.evaluate((secretKey) => {
      const dlg = document.getElementById('shareDialog');
      return {
        open: dlg?.open === true,
        meta: document.getElementById('shareBoardMeta')?.textContent?.trim() || '',
        errHidden: document.getElementById('shareQrErr')?.classList.contains('hidden') === true,
        leaksRawKey: (dlg?.textContent || '').includes(secretKey),
      };
    }, TEST_KEY_1);
    check(
      shareOpenState.open && shareOpenState.errHidden &&
      shareOpenState.meta.includes('Conical Lager') && shareOpenState.meta.includes('bd-test1234') &&
      !shareOpenState.leaksRawKey,
      `Share Board QR modal opened cleanly without raw key text ("${shareOpenState.meta}")`
    );

    const shareExpectedUrl = `${baseUrl}/#id=bd-test1234&k=${TEST_KEY_1}`;
    const shareQrCheck = await inspectQrCanvas(page, '#shareQrCanvas', shareExpectedUrl);
    check(
      shareQrCheck.exists && shareQrCheck.width === shareQrCheck.height && shareQrCheck.width >= 120 &&
      shareQrCheck.crispBinary && shareQrCheck.darkRatio > 0.12 && shareQrCheck.darkRatio < 0.65 && shareQrCheck.finderOk,
      `Share Board QR rendered crisp QR (${shareQrCheck.width}x${shareQrCheck.height}, v-size=${shareQrCheck.size}, dark=${((shareQrCheck.darkRatio || 0) * 100).toFixed(1)}%, finderOk=${shareQrCheck.finderOk})`
    );

    const ovShare = await hasNoHorizontalOverflow(page);
    check(ovShare.ok, `Share Board QR modal has no horizontal overflow (${ovShare.scrollWidth} <= ${ovShare.innerWidth})`);

    await page.click('#btnCloseShare');
    const shareClosedBtn = await page.evaluate(() => document.getElementById('shareDialog')?.open === false);
    check(shareClosedBtn, 'Share Board QR modal closes cleanly on Done button');

    await page.click('#btnShareQr');
    await page.mouse.click(4, 4);
    const shareClosedBackdrop = await page.evaluate(() => document.getElementById('shareDialog')?.open === false);
    check(shareClosedBackdrop, 'Share Board QR modal closes cleanly on backdrop click');

    // Visibility lifecycle (visibilitychange hidden -> visible) on active real board
    await page.click('button.nav-tab[data-view="dial"]');
    await page.waitForSelector('#viewDial:not(.hidden)', { timeout: 5000 });
    const visResult = await page.evaluate(async () => {
      const setVis = (state) => {
        Object.defineProperty(document, 'visibilityState', {
          configurable: true,
          get: () => state,
        });
        document.dispatchEvent(new Event('visibilitychange'));
      };

      setVis('hidden');
      const hiddenStatus = document.getElementById('statusText')?.textContent?.trim() || '';
      const hiddenLog = document.getElementById('logCode')?.textContent || '';

      await new Promise((r) => setTimeout(r, 80));

      setVis('visible');
      const visibleStatus = document.getElementById('statusText')?.textContent?.trim() || '';
      const visibleLog = document.getElementById('logCode')?.textContent || '';

      await new Promise((r) => setTimeout(r, 80));

      // Second quick background -> foreground cycle to catch leaked timers/duplicate state
      setVis('hidden');
      const hiddenStatus2 = document.getElementById('statusText')?.textContent?.trim() || '';
      setVis('visible');
      const visibleStatus2 = document.getElementById('statusText')?.textContent?.trim() || '';

      delete document.visibilityState;
      return {
        hiddenStatus,
        visibleStatus,
        hiddenStatus2,
        visibleStatus2,
        hasBgLog: hiddenLog.includes('App backgrounded'),
        hasResumeLog: visibleLog.includes('App resumed'),
      };
    });
    check(
      visResult.hiddenStatus === 'Paused' && visResult.hasBgLog &&
      visResult.visibleStatus === 'Signaling…' && visResult.hasResumeLog &&
      visResult.hiddenStatus2 === 'Paused' && visResult.visibleStatus2 === 'Signaling…',
      `visibilitychange hidden -> visible cleanly paused & resumed across 2 cycles (${visResult.hiddenStatus} -> ${visResult.visibleStatus})`
    );

    // Remove custom board from Settings
    await page.click('button.nav-tab[data-view="settings"]');
    await page.click('#btnRemoveCur');
    const afterRemove = await page.evaluate(() => ({
      switcher: document.getElementById('switcherName')?.textContent?.trim(),
      count: document.getElementById('allCount')?.textContent?.trim(),
      active: localStorage.getItem('brewdial.pwa.active.v1'),
      shareHidden: document.getElementById('btnShareQr')?.classList.contains('hidden') === true,
      shareDisabled: document.getElementById('btnShareQr')?.disabled === true,
    }));
    check(
      afterRemove.active === 'demo-0001' && afterRemove.switcher === 'Demo Fermenter' && afterRemove.count === 'Boards (1)',
      `removed custom board and fell back to Demo Fermenter (${afterRemove.count})`
    );
    check(
      afterRemove.shareHidden && afterRemove.shareDisabled,
      'Share Board QR button is hidden and disabled for keyless Demo board'
    );

    // Fragment pairing import (#id=bd-test1234&k=<43-char base64url>) + immediate hash scrubbing
    await page.goto(`${baseUrl}/index.html#id=bd-test1234&k=${TEST_KEY_2}`, { waitUntil: 'networkidle' });
    const fragState = await page.evaluate((expectedKey) => {
      const boards = JSON.parse(localStorage.getItem('brewdial.pwa.boards.v1') || '[]');
      const rec = boards.find((b) => b.id === 'bd-test1234');
      return {
        hash: location.hash,
        hrefLeaksKey: location.href.includes(expectedKey),
        active: localStorage.getItem('brewdial.pwa.active.v1'),
        storedKey: rec?.key || '',
        switcher: document.getElementById('switcherName')?.textContent?.trim() || '',
      };
    }, TEST_KEY_2);
    check(
      fragState.hash === '' && !fragState.hrefLeaksKey,
      `fragment pairing scrubbed location.hash immediately (hash="${fragState.hash}")`
    );
    check(
      fragState.active === 'bd-test1234' && fragState.storedKey === TEST_KEY_2,
      `fragment pairing saved board bd-test1234 & 43-char key to localStorage (switcher="${fragState.switcher}")`
    );

    // Verify SW does NOT cache /firmware/ assets
    const swFwBypass = await page.evaluate(async () => {
      const res = await fetch('./firmware/manifest.json', { cache: 'no-store' });
      const ok = res.ok;
      const binRes = await fetch('./firmware/demo/bootloader.bin', { cache: 'no-store' });
      const binOk = binRes.ok;
      const cacheNames = await caches.keys();
      const cachedFwUrls = [];
      for (const name of cacheNames) {
        const cache = await caches.open(name);
        const reqs = await cache.keys();
        for (const r of reqs) {
          if (r.url.includes('/firmware/')) cachedFwUrls.push(r.url);
        }
      }
      return { ok, binOk, cacheNames, cachedFwUrls };
    });
    check(
      swFwBypass.ok && swFwBypass.binOk && swFwBypass.cachedFwUrls.length === 0 && swFwBypass.cacheNames.includes('brewdial-pwa-v4'),
      `sw.js (${swFwBypass.cacheNames.join(',')}) bypassed caching for /firmware/ (cachedFw=${swFwBypass.cachedFwUrls.length})`
    );

    check(
      mobileErrors.length === 0,
      mobileErrors.length === 0 ? 'zero console/page errors on index.html' : `errors: ${mobileErrors.join('; ')}`
    );
    check(
      mobileBadResponses.length === 0,
      mobileBadResponses.length === 0 ? 'zero HTTP >= 400 responses on index.html' : `bad responses: ${mobileBadResponses.join('; ')}`
    );

    /* ========================================================================
     * 2. DESKTOP VIEWPORT (1280x800, dark) -> setup.html
     * ======================================================================== */
    console.log(`Desktop E2E (${baseUrl}/setup.html @ 1280x800 dark):`);
    desktopCtx = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      colorScheme: 'dark',
    });

    const setupPage = await desktopCtx.newPage();
    const setupErrors = [];
    const setupBadResponses = [];
    setupPage.on('pageerror', (err) => setupErrors.push(`pageerror: ${err.message}`));
    setupPage.on('console', (msg) => {
      if (msg.type() === 'error') setupErrors.push(`console.error: ${msg.text()}`);
    });
    setupPage.on('response', (res) => {
      if (res.status() >= 400) setupBadResponses.push(`${res.status()} ${res.url()}`);
    });

    await setupPage.goto(`${baseUrl}/setup.html`, { waitUntil: 'networkidle' });

    const connectVisible = await setupPage.isVisible('#cardConnect');
    const btnConnectVisible = await setupPage.isVisible('#btnConnect');
    const btnOpenFlasherVisible = await setupPage.isVisible('#btnOpenFlasher');
    const btnAnyVisible = await setupPage.isVisible('#btnConnectAny');
    check(
      connectVisible && btnConnectVisible && btnOpenFlasherVisible && btnAnyVisible,
      'setup.html connect card, USB buttons, and Flash button render cleanly'
    );

    const ovSetup = await hasNoHorizontalOverflow(setupPage);
    check(ovSetup.ok, `setup.html has no horizontal overflow (${ovSetup.scrollWidth} <= ${ovSetup.innerWidth})`);

    // Open Firmware Installer from #cardConnect ("Flash a brand-new board")
    await setupPage.click('#btnOpenFlasher');
    await setupPage.waitForSelector('#cardFlash:not(.hidden)', { timeout: 5000 });
    await setupPage.waitForSelector('#fwVariants .fw-variant', { timeout: 5000 });

    const fwUi0 = await setupPage.evaluate(() => {
      const cards = Array.from(document.querySelectorAll('#fwVariants .fw-variant')).map((el) => ({
        id: el.dataset.variantId,
        text: el.textContent.replace(/\s+/g, ' ').trim(),
        checked: Boolean(el.querySelector('input[type="radio"]')?.checked),
      }));
      return {
        version: document.getElementById('fwVersionBadge')?.textContent?.trim() || '',
        chip: document.getElementById('fwChipBadge')?.textContent?.trim() || '',
        eraseChecked: Boolean(document.getElementById('chkEraseAll')?.checked),
        eraseWarnHidden: Boolean(document.getElementById('eraseWarn')?.classList.contains('hidden')),
        cards,
      };
    });
    check(
      fwUi0.version === 'v0.1.0 · 7cdb82b' && fwUi0.chip === 'ESP32-S3' &&
      fwUi0.cards.length === 3 &&
      fwUi0.cards[0].id === 'demo' && fwUi0.cards[0].checked &&
      fwUi0.cards[1].id === 'ds18b20' && fwUi0.cards[2].id === 'pt100' &&
      !fwUi0.eraseChecked && fwUi0.eraseWarnHidden,
      `setup.html loaded 3 firmware variants (${fwUi0.version}, ${fwUi0.chip}, default=demo, eraseAll=false)`
    );

    // Switch variants (Demo -> DS18B20 -> PT100 -> Demo) and toggle #chkEraseAll warning
    await setupPage.click('#fwVariants .fw-variant[data-variant-id="ds18b20"]');
    const dsSelected = await setupPage.evaluate(() => document.querySelector('input[name="fwVariant"]:checked')?.value || '');
    await setupPage.click('#fwVariants .fw-variant[data-variant-id="pt100"]');
    const ptSelected = await setupPage.evaluate(() => document.querySelector('input[name="fwVariant"]:checked')?.value || '');
    await setupPage.click('#fwVariants .fw-variant[data-variant-id="demo"]');
    const demoSelected = await setupPage.evaluate(() => document.querySelector('input[name="fwVariant"]:checked')?.value || '');
    check(
      dsSelected === 'ds18b20' && ptSelected === 'pt100' && demoSelected === 'demo',
      `firmware variant switching works (${dsSelected} -> ${ptSelected} -> ${demoSelected})`
    );

    await setupPage.check('#chkEraseAll');
    const warnShown = await setupPage.isVisible('#eraseWarn');
    const ovFlashDesktop = await hasNoHorizontalOverflow(setupPage);
    await setupPage.uncheck('#chkEraseAll');
    const warnHiddenAgain = await setupPage.isHidden('#eraseWarn');
    check(warnShown && warnHiddenAgain, '#chkEraseAll toggles #eraseWarn visibility cleanly');
    check(ovFlashDesktop.ok, `setup.html #cardFlash has no horizontal overflow on desktop (${ovFlashDesktop.scrollWidth} <= ${ovFlashDesktop.innerWidth})`);

    // Direct unit checks on flasher.js (validateManifest, sha256Hex, SHA-256 mismatch, wrong-chip abort)
    const flasherUnit = await setupPage.evaluate(async (manifestFixture) => {
      const { validateManifest, sha256Hex, downloadAndVerifyParts, flashVariant } = await import('./js/flasher.js');

      const throwsFor = (fn) => {
        try { fn(); return false; } catch { return true; }
      };
      const rejectsFor = async (fn) => {
        try { await fn(); return false; } catch { return true; }
      };

      // Known SHA-256("brewdial")
      const helloHash = await sha256Hex(new TextEncoder().encode('brewdial'));
      const validOk = validateManifest(manifestFixture).schema === 1;

      const badSchema = throwsFor(() => validateManifest({ ...manifestFixture, schema: 2 }));
      const badChip = throwsFor(() => validateManifest({ ...manifestFixture, chipFamily: 'ESP32' }));
      const badPathTraversal = throwsFor(() => validateManifest({
        ...manifestFixture,
        variants: [{
          ...manifestFixture.variants[0],
          parts: [{ ...manifestFixture.variants[0].parts[0], path: '../secret.bin' }],
        }],
      }));
      const badExternalUrl = throwsFor(() => validateManifest({
        ...manifestFixture,
        variants: [{
          ...manifestFixture.variants[0],
          parts: [{ ...manifestFixture.variants[0].parts[0], path: 'https://evil.test/fw.bin' }],
        }],
      }));
      const nvsOverlapBlocked = throwsFor(() => validateManifest({
        ...manifestFixture,
        variants: [{
          ...manifestFixture.variants[0],
          parts: [{ ...manifestFixture.variants[0].parts[1], offset: 0x8000, size: 0x2000 }],
        }],
      }));
      const nvsOverlapAllowedWithFlag = validateManifest({
        ...manifestFixture,
        variants: [{
          ...manifestFixture.variants[0],
          parts: [{ ...manifestFixture.variants[0].parts[1], offset: 0x8000, size: 0x2000 }],
        }],
      }, { allowNvsOverlap: true }).schema === 1;

      // SHA-256 mismatch against corrupted in-memory binary must reject before touching chip
      const corruptVariant = {
        ...manifestFixture.variants[0],
        parts: [manifestFixture.variants[0].parts[3]],
      };
      const shaMismatchRejected = await rejectsFor(() =>
        downloadAndVerifyParts(corruptVariant, new URL('./firmware-corrupt/', location.href).href)
      );

      // Wrong chip (ESP32-C3) must reject AND still call transport.disconnect()
      let wrongChipDisconnected = false;
      class WrongChipTransport {
        async disconnect() { wrongChipDisconnected = true; }
      }
      class WrongChipLoader {
        constructor() { this.chip = { CHIP_NAME: 'ESP32-C3' }; }
        async main() { return 'ESP32-C3 (revision v0.4)'; }
        async writeFlash() { throw new Error('writeFlash must not run on wrong chip'); }
      }
      const wrongChipRejected = await rejectsFor(() =>
        flashVariant({
          port: {},
          variant: manifestFixture.variants[0],
          manifest: manifestFixture,
          baseUrl: new URL('./firmware/', location.href).href,
          TransportClass: WrongChipTransport,
          ESPLoaderClass: WrongChipLoader,
        })
      );

      return {
        helloHash,
        validOk,
        badSchema,
        badChip,
        badPathTraversal,
        badExternalUrl,
        nvsOverlapBlocked,
        nvsOverlapAllowedWithFlag,
        shaMismatchRejected,
        wrongChipRejected,
        wrongChipDisconnected,
      };
    }, mockFwManifest);

    const expectedBrewdialSha = crypto.createHash('sha256').update('brewdial').digest('hex');
    check(
      flasherUnit.helloHash === expectedBrewdialSha,
      `flasher.js sha256Hex matches Node crypto SHA-256 (${flasherUnit.helloHash.slice(0, 12)}…)`
    );
    check(
      flasherUnit.validOk && flasherUnit.badSchema && flasherUnit.badChip &&
      flasherUnit.badPathTraversal && flasherUnit.badExternalUrl &&
      flasherUnit.nvsOverlapBlocked && flasherUnit.nvsOverlapAllowedWithFlag,
      'flasher.js validateManifest enforces schema, chipFamily, safe relative paths, and NVS non-overlap'
    );
    check(
      flasherUnit.shaMismatchRejected,
      'flasher.js downloadAndVerifyParts rejects corrupted binary with SHA-256 mismatch'
    );
    check(
      flasherUnit.wrongChipRejected && flasherUnit.wrongChipDisconnected,
      'flasher.js rejects non-ESP32-S3 chip and disconnects transport cleanly'
    );

    // End-to-end mocked installFirmware() UI progress + reboot + @BD probe -> #cardReady
    const e2eFlash = await setupPage.evaluate(async (secretKey) => {
      const { installFirmware } = await import('./js/setup.js');

      const seenPcts = [];
      let flashArgs = null;
      let hardResetCalled = false;
      let transportDisconnected = false;
      let portOpenCount = 0;

      // Mock SerialPort that answers @BD info once reopened after flash
      let enqueueRx = null;
      const mockPort = {
        readable: null,
        writable: null,
        async open() {
          portOpenCount++;
          const enc = new TextEncoder();
          this.readable = new ReadableStream({
            start(controller) {
              enqueueRx = (text) => controller.enqueue(enc.encode(text));
            },
          });
          this.writable = new WritableStream({
            write(chunk) {
              const txt = new TextDecoder().decode(chunk);
              if (txt.includes('"cmd":"info"') && enqueueRx) {
                const reply = JSON.stringify({
                  ok: true,
                  cmd: 'info',
                  app: 'brewdial',
                  ver: '0.1.0',
                  id: 'bd-mock1234',
                  wifi: 'up',
                  ssid: 'BrewLab',
                  ip: '192.168.1.42',
                  signal: 'up',
                  heap: 163840,
                  key: secretKey,
                });
                setTimeout(() => enqueueRx(`@BD ${reply}\n`), 5);
              }
            },
          });
        },
        async setSignals() {},
        async close() {
          enqueueRx = null;
        },
      };

      class MockTransport {
        constructor(p) { this.device = p; }
        async disconnect() { transportDisconnected = true; }
      }

      class MockESPLoader {
        constructor(opts) {
          this.terminal = opts.terminal;
          this.chip = { CHIP_NAME: 'ESP32-S3' };
        }
        async main() {
          this.terminal?.writeLine('Chip is ESP32-S3 (QFN56) (revision v0.2)');
          return 'ESP32-S3 (QFN56) (revision v0.2)';
        }
        async writeFlash(opts) {
          flashArgs = {
            count: opts.fileArray.length,
            allUint8: opts.fileArray.every((f) => f.data instanceof Uint8Array),
            offsets: opts.fileArray.map((f) => f.address),
            flashSize: opts.flashSize,
            flashMode: opts.flashMode,
            flashFreq: opts.flashFreq,
            eraseAll: opts.eraseAll,
            compress: opts.compress,
          };
          for (let i = 0; i < opts.fileArray.length; i++) {
            const total = opts.fileArray[i].data.length;
            opts.reportProgress(i, 0, total);
            seenPcts.push(Number(document.getElementById('flashProgress')?.value || 0));
            opts.reportProgress(i, Math.floor(total / 2), total);
            seenPcts.push(Number(document.getElementById('flashProgress')?.value || 0));
            opts.reportProgress(i, total, total);
            seenPcts.push(Number(document.getElementById('flashProgress')?.value || 0));
          }
        }
        async after(mode) {
          if (mode === 'hard_reset') hardResetCalled = true;
        }
      }

      await installFirmware({
        portOverride: mockPort,
        TransportClass: MockTransport,
        ESPLoaderClass: MockESPLoader,
        rebootWaitMs: 25,
      });

      const serLogText = document.getElementById('serLog')?.textContent || '';
      return {
        flashArgs,
        hardResetCalled,
        transportDisconnected,
        portOpenCount,
        minPct: Math.min(...seenPcts),
        maxPct: Math.max(...seenPcts),
        finalPct: Number(document.getElementById('flashProgress')?.value || 0),
        readyVisible: !document.getElementById('cardReady')?.classList.contains('hidden'),
        updateBtnVisible: !document.getElementById('btnUpdateFw')?.classList.contains('hidden'),
        connText: document.getElementById('connText')?.textContent?.trim() || '',
        serLogHasEsptool: serLogText.includes('[esptool]') && serLogText.includes('SHA-256 OK'),
        serLogLeaksKey: serLogText.includes(secretKey),
      };
    }, TEST_KEY_1);

    check(
      e2eFlash.flashArgs &&
      e2eFlash.flashArgs.count === 4 &&
      e2eFlash.flashArgs.allUint8 &&
      JSON.stringify(e2eFlash.flashArgs.offsets) === JSON.stringify([0, 0x8000, 0xe000, 0x10000]) &&
      e2eFlash.flashArgs.flashSize === 'keep' &&
      e2eFlash.flashArgs.flashMode === 'keep' &&
      e2eFlash.flashArgs.flashFreq === 'keep' &&
      e2eFlash.flashArgs.compress === true &&
      e2eFlash.flashArgs.eraseAll === false,
      `installFirmware passed 4 Uint8Array regions at [0x0, 0x8000, 0xe000, 0x10000] with compress=true & eraseAll=false`
    );
    check(
      e2eFlash.hardResetCalled && e2eFlash.transportDisconnected && e2eFlash.portOpenCount === 1 &&
      e2eFlash.minPct >= 20 && e2eFlash.maxPct >= 95 && e2eFlash.finalPct === 100,
      `installFirmware drove progress (${e2eFlash.minPct}% -> ${e2eFlash.finalPct}%), hardReset, disconnected, and reopened port`
    );
    check(
      e2eFlash.readyVisible && e2eFlash.updateBtnVisible && e2eFlash.connText.includes('bd-mock1234') &&
      e2eFlash.serLogHasEsptool && !e2eFlash.serLogLeaksKey,
      `installFirmware auto-probed straight to #cardReady ("${e2eFlash.connText}") with redacted #serLog`
    );

    // Click "Update / Switch Firmware" from #cardReady -> opens #cardFlash in update mode -> Back returns to #cardReady
    await setupPage.click('#btnUpdateFw');
    const updateModeState = await setupPage.evaluate(() => ({
      flashVisible: !document.getElementById('cardFlash')?.classList.contains('hidden'),
      heading: document.getElementById('flashHeading')?.textContent?.trim() || '',
      installText: document.getElementById('btnInstallFw')?.textContent?.trim() || '',
      backVisible: !document.getElementById('btnBackFromFlash')?.classList.contains('hidden'),
    }));
    check(
      updateModeState.flashVisible && updateModeState.heading.includes('Update') &&
      updateModeState.installText === 'Install BrewDial Firmware' && updateModeState.backVisible,
      `#btnUpdateFw opened installer reusing connected port ("${updateModeState.heading}")`
    );
    await setupPage.click('#btnBackFromFlash');
    const backToReady = await setupPage.isVisible('#cardReady');
    check(backToReady, '#btnBackFromFlash returned cleanly to #cardReady');

    // Cleanly disconnect mocked serial port before continuing QR checks
    await setupPage.click('#btnDiscC');

    // Verify #btnRotateKey exists inside #cardReady and #serLog redaction handles pass & key safely
    const rotateKeyCheck = await setupPage.evaluate(() => {
      const card = document.getElementById('cardReady');
      const btn = document.getElementById('btnRotateKey');
      return {
        exists: Boolean(btn),
        inCardReady: Boolean(card && btn && card.contains(btn)),
        text: btn?.textContent?.trim() || '',
      };
    });
    check(
      rotateKeyCheck.exists && rotateKeyCheck.inCardReady,
      `setup.html #btnRotateKey exists in #cardReady ("${rotateKeyCheck.text}")`
    );

    const redactCheck = await setupPage.evaluate(async (secretKey) => {
      const { redactSerialLine } = await import('./js/setup.js');
      const wifiCmd = `>>> {"cmd":"wifi","ssid":"HomeBrew","pass":"SuperSecretPass!99"}`;
      const infoLine = `@BD {"ok":true,"cmd":"info","id":"bd-00b483f4","wifi":"up","signal":"up","key":"${secretKey}"}`;
      const fragLine = `Pair: https://rhart.dev/brewtal/app/#id=bd-00b483f4&k=${secretKey}`;
      const rWifi = redactSerialLine(wifiCmd);
      const rInfo = redactSerialLine(infoLine);
      const rFrag = redactSerialLine(fragLine);
      return {
        passRedacted: !rWifi.includes('SuperSecretPass!99') && rWifi.includes('"pass":"••••••••"') && rWifi.includes('"ssid":"HomeBrew"'),
        keyRedacted: !rInfo.includes(secretKey) && rInfo.includes('"key":"••••••••"') && rInfo.includes('"id":"bd-00b483f4"'),
        fragRedacted: !rFrag.includes(secretKey) && rFrag.includes('k=••••••••'),
      };
    }, TEST_KEY_1);
    check(
      redactCheck.passRedacted && redactCheck.keyRedacted && redactCheck.fragRedacted,
      'setup.js redactSerialLine redacts pass, key, and fragment k= while preserving non-secret fields'
    );

    // Render QR code using real qr.js module and inspect canvas pixels & finder structure
    const targetPairUrl = 'https://rhart.dev/brewtal/app/?id=bd-00b483f4';
    await setupPage.evaluate(async (url) => {
      const { drawQr } = await import('./js/qr.js');
      document.getElementById('cardReady').classList.remove('hidden');
      drawQr(document.getElementById('qrCanvas'), url);
    }, targetPairUrl);
    const qrCheck = await inspectQrCanvas(setupPage, '#qrCanvas', targetPairUrl);

    check(
      qrCheck.exists && qrCheck.width === qrCheck.height && qrCheck.width >= 120 && qrCheck.crispBinary &&
      qrCheck.darkRatio > 0.12 && qrCheck.darkRatio < 0.65 && qrCheck.finderOk,
      `qr.js rendered crisp legacy QR (${qrCheck.width}x${qrCheck.height}, v-size=${qrCheck.size}, dark=${((qrCheck.darkRatio || 0) * 100).toFixed(1)}%, finderOk=${qrCheck.finderOk})`
    );

    const targetFragPairUrl = `https://rhart.dev/brewtal/app/#id=bd-00b483f4&k=${TEST_KEY_1}`;
    await setupPage.evaluate(async (url) => {
      const { drawQr } = await import('./js/qr.js');
      drawQr(document.getElementById('qrCanvas'), url);
    }, targetFragPairUrl);
    const qrFragCheck = await inspectQrCanvas(setupPage, '#qrCanvas', targetFragPairUrl);
    check(
      qrFragCheck.exists && qrFragCheck.width === qrFragCheck.height && qrFragCheck.width >= 120 && qrFragCheck.crispBinary &&
      qrFragCheck.darkRatio > 0.12 && qrFragCheck.darkRatio < 0.65 && qrFragCheck.finderOk,
      `qr.js rendered crisp M2 fragment QR (${qrFragCheck.width}x${qrFragCheck.height}, v-size=${qrFragCheck.size}, dark=${((qrFragCheck.darkRatio || 0) * 100).toFixed(1)}%, finderOk=${qrFragCheck.finderOk})`
    );

    const ovSetupReady = await hasNoHorizontalOverflow(setupPage);
    check(ovSetupReady.ok, `setup.html #cardReady has no horizontal overflow (${ovSetupReady.scrollWidth} <= ${ovSetupReady.innerWidth})`);

    // 3. Mobile viewport overflow check on setup.html (390x844 dark)
    const mobileSetupPage = await mobileCtx.newPage();
    mobileSetupPage.on('pageerror', (err) => setupErrors.push(`mobile setup pageerror: ${err.message}`));
    mobileSetupPage.on('console', (msg) => {
      if (msg.type() === 'error') setupErrors.push(`mobile setup console.error: ${msg.text()}`);
    });
    mobileSetupPage.on('response', (res) => {
      if (res.status() >= 400) setupBadResponses.push(`${res.status()} ${res.url()}`);
    });
    await mobileSetupPage.goto(`${baseUrl}/setup.html`, { waitUntil: 'networkidle' });
    const ovMobConnect = await hasNoHorizontalOverflow(mobileSetupPage);
    await mobileSetupPage.click('#btnOpenFlasher');
    await mobileSetupPage.waitForSelector('#fwVariants .fw-variant', { timeout: 5000 });
    await mobileSetupPage.check('#chkEraseAll');
    const ovMobFlash = await hasNoHorizontalOverflow(mobileSetupPage);
    check(
      ovMobConnect.ok && ovMobFlash.ok,
      `setup.html @ 390x844 has no horizontal overflow (connect: ${ovMobConnect.scrollWidth}<=${ovMobConnect.innerWidth}, flash: ${ovMobFlash.scrollWidth}<=${ovMobFlash.innerWidth})`
    );
    await mobileSetupPage.close();

    check(
      setupErrors.length === 0,
      setupErrors.length === 0 ? 'zero console/page errors on setup.html' : `errors: ${setupErrors.join('; ')}`
    );
    check(
      setupBadResponses.length === 0,
      setupBadResponses.length === 0 ? 'zero HTTP >= 400 responses on setup.html' : `bad responses: ${setupBadResponses.join('; ')}`
    );
    check(
      notFoundPaths.length === 0,
      notFoundPaths.length === 0 ? 'zero 404 requests hit static server' : `server 404s: ${notFoundPaths.join(', ')}`
    );
  } catch (err) {
    threw = true;
    throw err;
  } finally {
    if (mobileCtx && tracePath) {
      if (fails > 0 || threw || traceAlways) {
        fs.mkdirSync(path.dirname(tracePath), { recursive: true });
        await mobileCtx.tracing.stop({ path: tracePath });
        console.log(`Saved Playwright trace: ${tracePath}`);
      } else {
        await mobileCtx.tracing.stop();
      }
    }
    if (desktopCtx) await desktopCtx.close();
    if (mobileCtx) await mobileCtx.close();
    await browser.close();
    server.close();
  }

  console.log(fails ? `FAILED (${fails})` : 'PASSED');
  process.exit(fails ? 1 : 0);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
