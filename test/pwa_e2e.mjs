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
 *      - Add Board <dialog> opens, validates empty input, closes on Cancel & backdrop click,
 *        saves a custom board, switches boards, renames, and removes a board
 *      - Dial, All Boards, and Settings tabs have no horizontal overflow
 *   2. Desktop viewport (1280x800, dark) on setup.html:
 *      - zero console errors, zero page errors, zero 404s
 *      - USB connect card renders cleanly with no horizontal overflow
 *      - qr.js renders a crisp, non-blank QR canvas for https://rhart.dev/brewtal/app/?id=bd-00b483f4
 */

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
  '.txt': 'text/plain; charset=utf-8',
};

function startServer(rootDir) {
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

async function run() {
  const dir = path.resolve(process.argv[2] || path.join(__dirname, '..', 'pwa'));
  const headed = Boolean(process.env.HEADED);
  const tracePath = process.env.TRACE_PATH ? path.resolve(process.env.TRACE_PATH) : '';
  const traceAlways = Boolean(process.env.TRACE_ALWAYS);

  if (!fs.existsSync(path.join(dir, 'index.html'))) {
    console.error(`PWA directory does not contain index.html: ${dir}`);
    process.exit(1);
  }

  const { server, port, notFoundPaths } = await startServer(dir);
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

    // Save a custom board
    await page.click('#btnAllAdd');
    await page.fill('#inBoardId', 'bd-test1234');
    await page.fill('#inBoardName', 'Conical IPA');
    await page.click('#addForm button[type="submit"]');
    const afterAdd = await page.evaluate(() => ({
      dialogOpen: document.getElementById('addDialog')?.open === true,
      switcher: document.getElementById('switcherName')?.textContent?.trim(),
      count: document.getElementById('allCount')?.textContent?.trim(),
      active: localStorage.getItem('brewdial.pwa.active.v1'),
    }));
    check(
      !afterAdd.dialogOpen && afterAdd.switcher === 'Conical IPA' && afterAdd.active === 'bd-test1234' && afterAdd.count === 'Boards (2)',
      `saved custom board bd-test1234 (switcher="${afterAdd.switcher}", ${afterAdd.count})`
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

    // Rename custom board from Settings
    await page.click('button.nav-tab[data-view="settings"]');
    await page.click('#btnRenameCur');
    const renameDialogState = await page.evaluate(() => ({
      open: document.getElementById('addDialog')?.open === true,
      readOnly: document.getElementById('inBoardId')?.readOnly === true,
      idVal: document.getElementById('inBoardId')?.value,
    }));
    check(
      renameDialogState.open && renameDialogState.readOnly && renameDialogState.idVal === 'bd-test1234',
      'Rename dialog opens with readonly Board ID'
    );
    await page.fill('#inBoardName', 'Conical Lager');
    await page.click('#addForm button[type="submit"]');
    const switcherAfterRename = (await page.textContent('#switcherName'))?.trim();
    await page.click('button.nav-tab[data-view="settings"]');
    const curLabelAfterRename = (await page.textContent('#curBoardLabel'))?.trim() || '';
    check(
      switcherAfterRename === 'Conical Lager' && curLabelAfterRename.includes('Conical Lager'),
      `renamed board cleanly ("${curLabelAfterRename}")`
    );

    // Remove custom board from Settings
    await page.click('#btnRemoveCur');
    const afterRemove = await page.evaluate(() => ({
      switcher: document.getElementById('switcherName')?.textContent?.trim(),
      count: document.getElementById('allCount')?.textContent?.trim(),
      active: localStorage.getItem('brewdial.pwa.active.v1'),
    }));
    check(
      afterRemove.active === 'demo-0001' && afterRemove.switcher === 'Demo Fermenter' && afterRemove.count === 'Boards (1)',
      `removed custom board and fell back to Demo Fermenter (${afterRemove.count})`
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
    const btnAnyVisible = await setupPage.isVisible('#btnConnectAny');
    check(connectVisible && btnConnectVisible && btnAnyVisible, 'setup.html connect card and USB buttons render cleanly');

    const ovSetup = await hasNoHorizontalOverflow(setupPage);
    check(ovSetup.ok, `setup.html has no horizontal overflow (${ovSetup.scrollWidth} <= ${ovSetup.innerWidth})`);

    // Render QR code using real qr.js module and inspect canvas pixels & finder structure
    const targetPairUrl = 'https://rhart.dev/brewtal/app/?id=bd-00b483f4';
    const qrCheck = await setupPage.evaluate(async (url) => {
      const { drawQr, encodeQr } = await import('./js/qr.js');
      const { size } = encodeQr(url);
      const canvas = document.getElementById('qrCanvas');
      document.getElementById('cardReady').classList.remove('hidden');
      drawQr(canvas, url);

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
        !isDarkAtMod(0, 0) &&
        isDarkAtMod(quiet, quiet) &&
        !isDarkAtMod(quiet + 1, quiet + 1) &&
        isDarkAtMod(quiet + 2, quiet + 2) &&
        isDarkAtMod(quiet, quiet + size - 1) &&
        isDarkAtMod(quiet + size - 1, quiet);

      return {
        width,
        height,
        size,
        scale,
        darkRatio: dark / (width * height),
        lightRatio: light / (width * height),
        crispBinary: other === 0,
        finderOk,
      };
    }, targetPairUrl);

    check(
      qrCheck.width === qrCheck.height && qrCheck.width >= 120 && qrCheck.crispBinary &&
      qrCheck.darkRatio > 0.12 && qrCheck.darkRatio < 0.65 && qrCheck.finderOk,
      `qr.js rendered crisp QR (${qrCheck.width}x${qrCheck.height}, v-size=${qrCheck.size}, dark=${(qrCheck.darkRatio * 100).toFixed(1)}%, finderOk=${qrCheck.finderOk})`
    );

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
