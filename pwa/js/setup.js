/**
 * Universal USB Setup, One-Click Web Flasher & QR Companion (pwa/setup.html):
 *   - Connects to a BrewDial ESP32-S3 over Web Serial (Chrome/Edge)
 *   - Filters port picker to known ESP32 USB-UART / native USB VIDs
 *   - Flashes official 4-region BrewDial firmware directly in the browser via vendored esptool-js
 *     (preserving NVS Wi-Fi & pairing key by default)
 *   - Auto-detects whether BrewDial is flashed & on Wi-Fi
 *   - Scans and saves home Wi-Fi directly over the USB wire (zero HTTP / open AP)
 *   - Displays a scannable QR code pointing straight at the hosted BrewDial PWA
 */

import { drawQr } from './qr.js';
import { flashVariant, loadManifest } from './flasher.js';

const $ = (id) => document.getElementById(id);

// Common ESP32-S3 native USB + UART bridge vendor IDs (hides Bluetooth COM ports)
const ESP_USB_FILTERS = [
  { usbVendorId: 0x303a }, // Espressif native USB
  { usbVendorId: 0x1a86 }, // WCH CH340 / CH343
  { usbVendorId: 0x10c4 }, // Silicon Labs CP210x
  { usbVendorId: 0x0403 }, // FTDI
];

let port = null;
let reader = null;
let writer = null;
let keepReading = false;
let readLoopPromise = null;
const pending = new Map();
let boardInfo = null;

// Firmware installer state
let fwManifest = null;
let fwBaseUrl = './firmware/';
let fwUnavailableReason = 'Loading firmware catalog…';
let selectedVariantId = '';
let flashEntryMode = 'fresh'; // 'fresh' | 'no-firmware' | 'update'
let isFlashing = false;

// Default PWA base points to the sibling BrewDial PWA (e.g. https://rhart.dev/brewtal/app/)
const defaultBase = new URL('./', location.href).href;
$('inBase').value = localStorage.getItem('brewdial.setup.base') || defaultBase;

const BOARD_KEY_RE = /^[A-Za-z0-9_-]{43}$/;

export function redactSerialLine(line) {
  if (typeof line !== 'string') return '';
  let out = line.replace(/("(?:key|pass)"\s*:\s*")([^"\\]*(?:\\.[^"\\]*)*)(")/gi, '$1••••••••$3');
  out = out.replace(/([#&?]k=)([A-Za-z0-9_-]{8,})/g, '$1••••••••');
  return out;
}

const serLines = [];
function log(line) {
  serLines.push(redactSerialLine(String(line ?? '')));
  if (serLines.length > 200) serLines.shift();
  const el = $('serLog');
  el.textContent = serLines.join('\n');
  el.parentElement.scrollTop = el.parentElement.scrollHeight;
}

function setConn(text, cls) {
  $('connText').textContent = text;
  $('connPill').className = `pill${cls ? ' ' + cls : ''}`;
}

function showCard(id) {
  ['cardConnect', 'cardFlash', 'cardWifi', 'cardReady'].forEach((c) => {
    $(c).classList.toggle('hidden', c !== id);
  });
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

function getSelectedVariant() {
  if (!fwManifest || !Array.isArray(fwManifest.variants)) return null;
  return fwManifest.variants.find((v) => v.id === selectedVariantId) || fwManifest.variants[0] || null;
}

function updateVariantSelectionUI() {
  const cards = $('fwVariants').querySelectorAll('.fw-variant');
  for (const card of cards) {
    const radio = card.querySelector('input[type="radio"]');
    const checked = Boolean(radio && radio.value === selectedVariantId);
    if (radio) radio.checked = checked;
    card.classList.toggle('is-selected', checked);
  }
}

function renderFirmwareCatalog() {
  const metaRow = $('fwMetaRow');
  const unavail = $('fwUnavailable');
  const fieldset = $('fwVariantFieldset');
  const list = $('fwVariants');
  const eraseWrap = $('fwEraseWrap');

  list.textContent = '';

  if (!fwManifest) {
    metaRow.classList.add('hidden');
    fieldset.classList.add('hidden');
    eraseWrap.classList.add('hidden');
    unavail.textContent = fwUnavailableReason || 'Prebuilt firmware images are not available on this server.';
    unavail.classList.remove('hidden');
    updateFlashCardButtons();
    return;
  }

  unavail.classList.add('hidden');
  const verParts = [];
  if (fwManifest.version) verParts.push(`v${fwManifest.version}`);
  if (fwManifest.commit) verParts.push(fwManifest.commit);
  $('fwVersionBadge').textContent = verParts.join(' · ') || 'Prebuilt';
  $('fwChipBadge').textContent = fwManifest.chipFamily || 'ESP32-S3';
  metaRow.classList.remove('hidden');

  if (!selectedVariantId || !fwManifest.variants.some((v) => v.id === selectedVariantId)) {
    selectedVariantId = fwManifest.variants[0].id;
  }

  for (const variant of fwManifest.variants) {
    const label = document.createElement('label');
    label.className = 'fw-variant';
    label.dataset.variantId = variant.id;

    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'fwVariant';
    radio.value = variant.id;
    radio.checked = variant.id === selectedVariantId;
    radio.addEventListener('change', () => {
      if (radio.checked) {
        selectedVariantId = variant.id;
        updateVariantSelectionUI();
      }
    });

    const body = document.createElement('span');
    body.className = 'fw-variant-body';

    const top = document.createElement('span');
    top.className = 'fw-variant-top';

    const title = document.createElement('span');
    title.className = 'fw-variant-name';
    title.textContent = variant.name;

    const totalBytes = (variant.parts || []).reduce((sum, p) => sum + (p.size || 0), 0);
    const sizeBadge = document.createElement('span');
    sizeBadge.className = 'mute mono num fw-variant-size';
    sizeBadge.textContent = formatBytes(totalBytes);

    top.append(title, sizeBadge);

    const desc = document.createElement('span');
    desc.className = 'mute fw-variant-desc';
    desc.textContent = variant.description;

    body.append(top, desc);
    label.append(radio, body);
    list.appendChild(label);
  }

  updateVariantSelectionUI();
  fieldset.classList.remove('hidden');
  eraseWrap.classList.remove('hidden');
  updateFlashCardButtons();
}

function updateFlashCardButtons() {
  const hasCatalog = Boolean(fwManifest);
  const btnInstall = $('btnInstallFw');
  const btnRecheck = $('btnRecheck');
  const btnBack = $('btnBackFromFlash');
  const btnDisc = $('btnDiscA');

  btnInstall.disabled = isFlashing || !hasCatalog;
  if (isFlashing) {
    btnInstall.textContent = 'Flashing…';
  } else if (port) {
    btnInstall.textContent = 'Install BrewDial Firmware';
  } else {
    btnInstall.textContent = 'Select USB Port & Flash';
  }

  btnRecheck.classList.toggle('hidden', flashEntryMode !== 'no-firmware' || !port);
  btnRecheck.disabled = isFlashing;

  const showBack = flashEntryMode === 'fresh' || flashEntryMode === 'update';
  btnBack.classList.toggle('hidden', !showBack);
  btnBack.textContent = flashEntryMode === 'update' ? 'Back to Board' : 'Back';
  btnBack.disabled = isFlashing;

  btnDisc.classList.toggle('hidden', !port);
  btnDisc.disabled = isFlashing;

  const radios = $('fwVariants').querySelectorAll('input[type="radio"]');
  for (const r of radios) r.disabled = isFlashing;
  $('chkEraseAll').disabled = isFlashing;
}

function openFlasher(mode) {
  flashEntryMode = mode;
  $('flashErr').classList.add('hidden');
  $('flashErr').textContent = '';

  if (!isFlashing) {
    $('flashProgressWrap').classList.add('hidden');
    $('flashProgress').value = 0;
    $('flashPct').textContent = '0%';
    $('flashStatus').textContent = 'Preparing…';
    $('chkEraseAll').checked = false;
    $('eraseWarn').classList.add('hidden');
  }

  if (mode === 'no-firmware') {
    $('flashHeading').textContent = 'BrewDial firmware not detected';
    $('flashLead').textContent =
      'This USB serial port did not reply to the BrewDial @BD probe. Install BrewDial firmware directly over USB below, or press RESET on the board and click Recheck.';
  } else if (mode === 'update') {
    const idLabel = boardInfo && boardInfo.id ? ` (${boardInfo.id})` : '';
    $('flashHeading').textContent = 'Update or Switch Firmware';
    $('flashLead').textContent =
      `Install a new build or switch temperature probes on your board${idLabel}. Saved Wi-Fi credentials and pairing key stay intact by default.`;
  } else {
    $('flashHeading').textContent = 'Install BrewDial Firmware';
    $('flashLead').textContent =
      'Choose the firmware build matching your temperature probe, then select your ESP32-S3 board over USB. Saved Wi-Fi and pairing keys stay intact unless you check Erase all flash.';
  }

  updateFlashCardButtons();
  showCard('cardFlash');
}

async function initFirmwareManifest() {
  try {
    const result = await loadManifest('./firmware/manifest.json');
    if (result.available) {
      fwManifest = result.manifest;
      fwBaseUrl = result.baseUrl;
      fwUnavailableReason = '';
    } else {
      fwManifest = null;
      fwUnavailableReason = result.reason;
    }
  } catch (err) {
    fwManifest = null;
    fwUnavailableReason = `Firmware catalog unavailable: ${err.message}`;
    log(`[flash] ${fwUnavailableReason}`);
  }
  renderFirmwareCatalog();
}

async function readLoop() {
  const dec = new TextDecoder();
  let buf = '';
  try {
    while (keepReading) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        if (!line) continue;
        log(line);
        if (line.startsWith('@BD ')) {
          try {
            const msg = JSON.parse(line.slice(4));
            const wait = pending.get(msg.cmd);
            if (wait) {
              pending.delete(msg.cmd);
              wait.resolve(msg);
            }
          } catch { /* ignore */ }
        }
      }
    }
  } catch (err) {
    if (keepReading) log(`[serial closed: ${err.message}]`);
  }
}

async function openSerialSession(targetPort) {
  await targetPort.open({ baudRate: 115200 });
  try { await targetPort.setSignals({ dataTerminalReady: false, requestToSend: false }); } catch { /* ignore */ }
  keepReading = true;
  reader = targetPort.readable.getReader();
  writer = targetPort.writable.getWriter();
  readLoopPromise = readLoop();
}

async function releaseSerialSession({ closePort = true } = {}) {
  keepReading = false;
  for (const [, w] of pending) w.reject(new Error('USB session paused'));
  pending.clear();
  try { if (reader) { await reader.cancel(); } } catch { /* ignore */ }
  if (readLoopPromise) {
    try { await readLoopPromise; } catch { /* ignore */ }
    readLoopPromise = null;
  }
  try { if (reader) { reader.releaseLock(); } } catch { /* ignore */ }
  try { if (writer) { writer.releaseLock(); } } catch { /* ignore */ }
  reader = writer = null;
  if (closePort && port) {
    try { await port.close(); } catch { /* ignore */ }
  }
}

async function sendCmd(obj, timeoutMs = 4000) {
  if (!writer) throw new Error('USB not connected');
  const line = `${JSON.stringify(obj)}\n`;
  const safeObj = obj && typeof obj === 'object' ? { ...obj } : obj;
  if (safeObj && safeObj.pass) safeObj.pass = '••••••••';
  if (safeObj && safeObj.key) safeObj.key = '••••••••';
  log(`>>> ${JSON.stringify(safeObj)}`);
  const prev = pending.get(obj.cmd);
  if (prev) {
    pending.delete(obj.cmd);
    prev.reject(new Error(`Superseded by new ${obj.cmd} command`));
  }
  const promise = new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      pending.delete(obj.cmd);
      reject(new Error(`Timed out waiting for ${obj.cmd}`));
    }, timeoutMs);
    pending.set(obj.cmd, {
      resolve: (m) => { clearTimeout(t); resolve(m); },
      reject: (err) => { clearTimeout(t); reject(err); },
    });
  });
  await writer.write(new TextEncoder().encode(line));
  return promise;
}

function safeBaseUrl() {
  const raw = $('inBase').value.trim();
  if (!raw) return defaultBase;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.href;
  } catch { /* fall back */ }
  return defaultBase;
}

function cleanBaseForFragment() {
  const base = safeBaseUrl();
  const hashIdx = base.indexOf('#');
  return hashIdx >= 0 ? base.slice(0, hashIdx) : base;
}

function pairUrl() {
  const base = cleanBaseForFragment();
  const id = encodeURIComponent(boardInfo.id);
  if (typeof boardInfo.key === 'string' && BOARD_KEY_RE.test(boardInfo.key)) {
    return `${base}#id=${id}&k=${encodeURIComponent(boardInfo.key)}`;
  }
  return `${base}${base.includes('?') ? '&' : '?'}id=${id}`;
}

function maskedPairUrl() {
  const base = cleanBaseForFragment();
  const id = encodeURIComponent(boardInfo.id);
  if (typeof boardInfo.key === 'string' && BOARD_KEY_RE.test(boardInfo.key)) {
    return `${base}#id=${id}&k=••••`;
  }
  return `${base}${base.includes('?') ? '&' : '?'}id=${id}`;
}

function updateQr() {
  if (!boardInfo || !boardInfo.id) return;
  const raw = $('inBase').value.trim();
  if (!raw || safeBaseUrl() === raw || raw === defaultBase) {
    localStorage.setItem('brewdial.setup.base', raw);
  }
  const url = pairUrl();
  $('pairUrlPreview').textContent = maskedPairUrl();
  $('btnOpenDial').href = url;
  try {
    drawQr($('qrCanvas'), url);
  } catch (err) {
    log(`QR error: ${err.message}`);
  }
}

function showReady(info) {
  boardInfo = info;
  const dl = $('infoDl');
  dl.textContent = '';
  const hasKey = typeof info.key === 'string' && BOARD_KEY_RE.test(info.key);
  const rows = [
    ['Board ID', info.id || '–'],
    ['Firmware', `${info.app || 'brewdial'} ${info.ver || ''}`.trim()],
    ['Wi-Fi', `${info.ssid || '–'} · ${info.ip || '–'}`],
    ['Signaling', `${info.signal || '–'} · ${info.heap ? Math.round(info.heap / 1024) + ' KB free' : '–'}`],
    ['Pairing key', hasKey ? 'Configured (protected)' : 'Not set (legacy firmware)'],
  ];
  for (const [k, v] of rows) {
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.className = 'mono';
    dd.textContent = v;
    dl.append(dt, dd);
  }
  updateQr();
  showCard('cardReady');
}

async function probeBoard() {
  setConn('Probing board…', 'warn');
  let info = null;
  for (let i = 0; i < 6; i++) {
    try { info = await sendCmd({ cmd: 'info' }, 1500); } catch { /* retry */ }
    if (info && info.app === 'brewdial') {
      if (info.wifi === 'connecting' && i < 5) {
        setConn(`USB · ${info.id} (joining Wi-Fi…)`, 'warn');
        await new Promise((r) => setTimeout(r, 1500));
        continue;
      }
      break;
    }
  }
  if (!info || info.app !== 'brewdial') {
    setConn('USB connected (no BrewDial)', 'warn');
    openFlasher('no-firmware');
    return;
  }
  boardInfo = info;
  setConn(`USB · ${info.id}`, 'ok');
  if (info.wifi === 'up' && info.ip) {
    showReady(info);
  } else {
    $('wifiId').textContent = info.id;
    $('btnBackReady').classList.add('hidden');
    showCard('cardWifi');
    doScan();
  }
}

async function connectUsb(filtered = true) {
  $('connectErr').classList.add('hidden');
  if (!('serial' in navigator)) {
    $('connectErr').textContent = 'Web Serial requires Chrome or Edge on desktop.';
    $('connectErr').classList.remove('hidden');
    return;
  }
  try {
    port = await navigator.serial.requestPort(filtered ? { filters: ESP_USB_FILTERS } : {});
    await openSerialSession(port);
    await probeBoard();
  } catch (err) {
    if (err.name === 'NotFoundError') return; // user cancelled picker
    await disconnectUsb();
    $('connectErr').textContent = err.message;
    $('connectErr').classList.remove('hidden');
  }
}

async function disconnectUsb() {
  await releaseSerialSession({ closePort: true });
  port = null;
  boardInfo = null;
  setConn('USB disconnected', '');
  showCard('cardConnect');
}

/**
 * Execute the full browser flashing workflow on the currently connected SerialPort
 * (or prompt for one if entered via "Flash a brand-new board"), then wait for
 * reboot, reopen the same SerialPort at 115200, and auto-probe the board.
 *
 * Optional dependency overrides exist solely for deterministic E2E verification.
 */
export async function installFirmware(overrides = {}) {
  if (isFlashing) return;
  $('flashErr').classList.add('hidden');
  $('flashErr').textContent = '';

  const variant = getSelectedVariant();
  if (!fwManifest || !variant) {
    $('flashErr').textContent = 'Firmware catalog is not available.';
    $('flashErr').classList.remove('hidden');
    return;
  }

  let targetPort = overrides.portOverride || port;
  if (!targetPort) {
    if (!('serial' in navigator)) {
      $('flashErr').textContent = 'Web Serial requires Chrome or Edge on desktop.';
      $('flashErr').classList.remove('hidden');
      return;
    }
    try {
      targetPort = await navigator.serial.requestPort({ filters: ESP_USB_FILTERS });
      port = targetPort;
    } catch (err) {
      if (err.name === 'NotFoundError') return; // user cancelled picker
      $('flashErr').textContent = err.message;
      $('flashErr').classList.remove('hidden');
      return;
    }
  } else if (overrides.portOverride) {
    port = overrides.portOverride;
  }

  const eraseAll = $('chkEraseAll').checked;
  if (eraseAll && !overrides.skipConfirm) {
    const ok = window.confirm(
      'Erase ALL flash memory on this board? Saved Wi-Fi credentials and the 256-bit pairing key will be permanently wiped.',
    );
    if (!ok) return;
  }

  isFlashing = true;
  updateFlashCardButtons();
  $('flashProgressWrap').classList.remove('hidden');
  $('flashProgress').value = 0;
  $('flashPct').textContent = '0%';
  $('flashStatus').textContent = 'Preparing firmware…';
  setConn('Flashing firmware…', 'warn');

  const hadOpenSession = Boolean(reader || writer);
  try {
    if (hadOpenSession) {
      log('[flash] Releasing active serial session for bootloader…');
      await releaseSerialSession({ closePort: true });
      await new Promise((r) => setTimeout(r, 60));
    }

    const flashOpts = {
      port: targetPort,
      variant,
      manifest: fwManifest,
      baseUrl: fwBaseUrl,
      eraseAll,
      onProgress: ({ percent, message }) => {
        $('flashProgress').value = percent;
        $('flashPct').textContent = `${percent}%`;
        if (message) $('flashStatus').textContent = message;
      },
      onLog: (line) => log(line),
    };
    if (overrides.TransportClass) flashOpts.TransportClass = overrides.TransportClass;
    if (overrides.ESPLoaderClass) flashOpts.ESPLoaderClass = overrides.ESPLoaderClass;
    if (overrides.fetchImpl) flashOpts.fetchImpl = overrides.fetchImpl;

    await flashVariant(flashOpts);

    // Wait for ESP32-S3 to boot freshly flashed BrewDial firmware
    const rebootWaitMs = typeof overrides.rebootWaitMs === 'number' ? overrides.rebootWaitMs : 1800;
    $('flashStatus').textContent = 'Waiting for board to reboot…';
    await new Promise((r) => setTimeout(r, rebootWaitMs));

    try {
      await openSerialSession(targetPort);
    } catch (reopenErr) {
      // Native USB-CDC boards can briefly re-enumerate after hard reset
      log(`[flash] Board rebooted (re-open deferred: ${reopenErr.message})`);
      port = null;
      setConn('Firmware installed — reconnect USB', 'ok');
      $('connectErr').textContent = 'Firmware installed! Click Connect Board over USB to continue setup.';
      $('connectErr').classList.remove('hidden');
      showCard('cardConnect');
      return;
    }

    isFlashing = false;
    updateFlashCardButtons();
    await probeBoard();
  } catch (err) {
    log(`[flash error] ${err.message}`);
    $('flashErr').textContent = err.message;
    $('flashErr').classList.remove('hidden');
    $('flashStatus').textContent = 'Flash failed.';
    setConn('Flash failed', 'bad');

    // Attempt to reopen serial session if we previously held it open
    if (hadOpenSession && port) {
      try {
        await openSerialSession(port);
        setConn(boardInfo && boardInfo.id ? `USB · ${boardInfo.id}` : 'USB connected', 'warn');
      } catch {
        port = null;
        setConn('USB disconnected', '');
      }
    }
  } finally {
    isFlashing = false;
    updateFlashCardButtons();
  }
}

async function doScan() {
  $('scanStatus').textContent = 'Scanning…';
  $('btnScan').disabled = true;
  try {
    const res = await sendCmd({ cmd: 'scan' }, 7000);
    const list = $('netList');
    list.textContent = '';
    if (res && Array.isArray(res.networks) && res.networks.length) {
      for (const n of res.networks) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'net-btn';
        const left = document.createElement('span');
        left.textContent = `${n.ssid}${n.sec ? ' (WPA)' : ''}`;
        const right = document.createElement('span');
        right.className = 'mute num';
        right.textContent = `${n.rssi} dBm`;
        btn.append(left, right);
        btn.addEventListener('click', () => {
          $('inSsid').value = n.ssid;
          $('inPass').focus();
        });
        list.appendChild(btn);
      }
      list.classList.remove('hidden');
      $('scanStatus').textContent = `${res.networks.length} networks found`;
    } else {
      $('scanStatus').textContent = 'No networks returned';
    }
  } catch (err) {
    $('scanStatus').textContent = err.message;
  }
  $('btnScan').disabled = false;
}

async function saveWifi(e) {
  e.preventDefault();
  $('wifiErr').classList.add('hidden');
  const ssid = $('inSsid').value.trim();
  const pass = $('inPass').value;
  if (!ssid) {
    $('wifiErr').textContent = 'Enter a Wi-Fi network name first.';
    $('wifiErr').classList.remove('hidden');
    return;
  }
  $('btnSaveWifi').disabled = true;
  $('btnSaveWifi').textContent = 'Joining Wi-Fi…';
  try {
    const res = await sendCmd({ cmd: 'wifi', ssid, pass }, 20000);
    if (res && res.ok) {
      $('inPass').value = '';
      const info = await sendCmd({ cmd: 'info' }, 3000);
      showReady(info || res);
    } else {
      $('wifiErr').textContent = `Wi-Fi join failed: ${(res && res.err) || 'unknown error'}`;
      $('wifiErr').classList.remove('hidden');
    }
  } catch (err) {
    $('wifiErr').textContent = err.message;
    $('wifiErr').classList.remove('hidden');
  }
  $('btnSaveWifi').disabled = false;
  $('btnSaveWifi').textContent = 'Save & Join Wi-Fi over USB';
}

$('btnConnect').addEventListener('click', () => connectUsb(true));
$('btnOpenFlasher').addEventListener('click', () => openFlasher('fresh'));
$('btnConnectAny').addEventListener('click', () => connectUsb(false));
$('btnInstallFw').addEventListener('click', () => installFirmware());
$('btnRecheck').addEventListener('click', probeBoard);
$('btnBackFromFlash').addEventListener('click', () => {
  if (flashEntryMode === 'update' && boardInfo) {
    showCard('cardReady');
  } else {
    showCard('cardConnect');
  }
});
$('chkEraseAll').addEventListener('change', () => {
  $('eraseWarn').classList.toggle('hidden', !$('chkEraseAll').checked);
});
$('btnUpdateFw').addEventListener('click', () => openFlasher('update'));
$('btnScan').addEventListener('click', doScan);
$('wifiForm').addEventListener('submit', saveWifi);
$('btnChangeWifi').addEventListener('click', () => {
  $('wifiId').textContent = boardInfo ? boardInfo.id : '';
  $('inSsid').value = (boardInfo && boardInfo.ssid) || '';
  $('inPass').value = '';
  $('btnBackReady').classList.remove('hidden');
  showCard('cardWifi');
  doScan();
});
$('btnBackReady').addEventListener('click', () => showCard('cardReady'));
$('btnRotateKey').addEventListener('click', async () => {
  if (!window.confirm('Generate a new pairing key for this board? Previously paired phones will need to re-scan the new QR code.')) return;
  $('btnRotateKey').disabled = true;
  try {
    const res = await sendCmd({ cmd: 'rotate_key' }, 5000);
    if (res && res.ok && typeof res.key === 'string' && BOARD_KEY_RE.test(res.key)) {
      boardInfo = { ...(boardInfo || {}), key: res.key };
      showReady(boardInfo);
      log('Pairing key rotated — QR code updated');
    } else {
      log(`Rotate key failed: ${(res && res.err) || 'invalid response'}`);
    }
  } catch (err) {
    log(`Rotate key failed: ${err.message}`);
  } finally {
    $('btnRotateKey').disabled = false;
  }
});
$('btnForget').addEventListener('click', async () => {
  if (!window.confirm('Forget saved Wi-Fi credentials on this BrewDial board?')) return;
  $('btnForget').disabled = true;
  try {
    await sendCmd({ cmd: 'forget' }, 4000);
    const info = await sendCmd({ cmd: 'info' }, 3000);
    if (info) boardInfo = info;
    $('wifiId').textContent = (boardInfo && boardInfo.id) || '';
    $('inSsid').value = '';
    $('inPass').value = '';
    $('btnBackReady').classList.add('hidden');
    showCard('cardWifi');
    doScan();
  } catch (err) {
    log(`Forget Wi-Fi failed: ${err.message}`);
  } finally {
    $('btnForget').disabled = false;
  }
});
$('inBase').addEventListener('input', updateQr);
$('btnDiscA').addEventListener('click', disconnectUsb);
$('btnDiscB').addEventListener('click', disconnectUsb);
$('btnDiscC').addEventListener('click', disconnectUsb);

if ('serial' in navigator) {
  navigator.serial.addEventListener('disconnect', (event) => {
    if (port && event.target === port && !isFlashing) {
      log('[USB cable disconnected]');
      disconnectUsb();
    }
  });
}

initFirmwareManifest();
