/**
 * Universal USB Setup & QR Companion (pwa/setup.html):
 *   - Connects to a BrewDial ESP32-S3 over Web Serial (Chrome/Edge)
 *   - Filters port picker to known ESP32 USB-UART / native USB VIDs
 *   - Auto-detects whether BrewDial is flashed & on Wi-Fi
 *   - Scans and saves home Wi-Fi directly over the USB wire (zero HTTP / open AP)
 *   - Displays a scannable QR code pointing straight at the hosted BrewDial PWA
 */

import { drawQr } from './qr.js';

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
const pending = new Map();
let boardInfo = null;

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
    showCard('cardFlash');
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
    await port.open({ baudRate: 115200 });
    try { await port.setSignals({ dataTerminalReady: false, requestToSend: false }); } catch { /* ignore */ }
    keepReading = true;
    reader = port.readable.getReader();
    writer = port.writable.getWriter();
    readLoop();
    await probeBoard();
  } catch (err) {
    if (err.name === 'NotFoundError') return; // user cancelled picker
    await disconnectUsb();
    $('connectErr').textContent = err.message;
    $('connectErr').classList.remove('hidden');
  }
}

async function disconnectUsb() {
  keepReading = false;
  for (const [, w] of pending) w.reject(new Error('USB disconnected'));
  pending.clear();
  try { if (reader) { await reader.cancel(); reader.releaseLock(); } } catch { /* ignore */ }
  try { if (writer) { writer.releaseLock(); } } catch { /* ignore */ }
  try { if (port) { await port.close(); } } catch { /* ignore */ }
  port = reader = writer = null;
  setConn('USB disconnected', '');
  showCard('cardConnect');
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
$('btnConnectAny').addEventListener('click', () => connectUsb(false));
$('btnRecheck').addEventListener('click', probeBoard);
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
    if (port && event.target === port) {
      log('[USB cable disconnected]');
      disconnectUsb();
    }
  });
}
