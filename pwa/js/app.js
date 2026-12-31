/**
 * BrewDial PWA main controller:
 *   - Multi-fermenter popover switcher (with non-popover fallback)
 *   - Smoked-glass dial + target +/- + Ferment/Cold Crash/Pause mode control + 12 h history chart
 *   - Schedule & Batch tab (Constant vs Schedule, up to 8 editable steps, Start Day 1, Sync Clock)
 *   - All Boards overview + Settings (Units, Controller Tuning, Broker, Factory Reset, QR Share)
 */

import { drawQr } from './qr.js';
import {
  getActiveBoardId,
  getBoards,
  getBroker,
  getUnits,
  isValidBoardId,
  isValidBoardKey,
  isValidBrokerUrl,
  removeBoard,
  setActiveBoardId,
  setBroker,
  setUnits,
  upsertBoard,
} from './store.js';
import { DemoTransport, WebRtcTransport } from './transport.js';
import {
  MAX_STEPS,
  Mode,
  Profile,
  STEP_DONE,
  Tuning,
  cToF,
  fToC,
  toCC,
} from './wire_v1.js';

const $ = (id) => document.getElementById(id);

function escXml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

// App state
const query = new URLSearchParams(location.search);
const RETRY_DELAYS_MS = [1500, 3000, 5000];
let view = 'dial'; // dial | schedule | all | settings
let transport = null;
let connGen = 0;
let retryCount = 0;
let retryTimer = null;
let lastState = null;
let lastSettings = null;
let localTargetF = null;
let lastNudgeAt = 0;
let historySamplesC = [];
let historyMsPerSample = 0;
let historySyncing = false;
let liveFallbackC = [];
let msgCount = 0;
let connStatus = { kind: 'idle', label: 'Idle' };
let diag = {
  pathText: '–',
  pathLan: false,
  pathRelay: false,
  sig: '–',
  connectMs: null,
  rttMs: null,
  heap: null,
  heapMin: null,
  stack: null,
  up: null,
};
let logs = [];
let tuningDirty = false;
let batchDirty = false;
let editingStepIdx = null;
let pendingResetId = 0;
const tBoot = performance.now();

// Seed board from URL fragment (#id=...&k=...) or query (?id=... / ?demo=1)
const qBroker = (query.get('broker') || '').trim();
let sessionBroker = (qBroker && isValidBrokerUrl(qBroker)) ? qBroker : '';

function importFromHash() {
  const rawHash = location.hash.startsWith('#') ? location.hash.slice(1) : '';
  if (!rawHash) return false;
  const hashParams = new URLSearchParams(rawHash);
  const hId = (hashParams.get('id') || '').trim();
  const hKey = (hashParams.get('k') || '').trim();
  let imported = false;
  if (hId && isValidBoardId(hId)) {
    upsertBoard(hId, '', isValidBoardKey(hKey) ? hKey : '');
    imported = true;
  }
  if (hashParams.has('k') || hashParams.has('id')) {
    try {
      const cleanUrl = `${location.pathname}${location.search}`;
      history.replaceState(null, '', cleanUrl);
    } catch { /* ignore */ }
  }
  return imported;
}

const importedHash = importFromHash();
const qId = (query.get('id') || '').trim();
if (!importedHash) {
  if (qId && isValidBoardId(qId)) upsertBoard(qId);
  else if (query.get('demo') === '1') upsertBoard('demo-0001', 'Demo Fermenter');
}

function effectiveBroker() {
  return sessionBroker || getBroker();
}

function activeBoard() {
  const boards = getBoards();
  const id = getActiveBoardId();
  return boards.find((b) => b.id === id) || boards[0] || null;
}

function isCelsius() { return getUnits() === 'C'; }
function unitSym() { return isCelsius() ? '°C' : '°F'; }

function fmtTempF(f) {
  if (typeof f !== 'number' || Number.isNaN(f)) return '--.-';
  return isCelsius() ? fToC(f).toFixed(1) : f.toFixed(1);
}

function fmtTempC(c) {
  if (typeof c !== 'number' || Number.isNaN(c)) return '--.-';
  return isCelsius() ? c.toFixed(1) : cToF(c).toFixed(1);
}

function diffCToDisp(diffC) {
  return isCelsius() ? diffC : (diffC * 9) / 5;
}

function dispDiffToC(val) {
  return isCelsius() ? val : (val * 5) / 9;
}

function dispTempToC(val) {
  return isCelsius() ? val : fToC(val);
}

function tempCToDisp(c) {
  return isCelsius() ? c : cToF(c);
}

function isConnectedReady() {
  return connStatus.kind === 'connected' && Boolean(transport) && Boolean(lastState);
}

function appendLog(line) {
  const stamp = ((performance.now() - tBoot) / 1000).toFixed(2).padStart(7);
  logs.unshift(`${stamp}  ${line}`);
  if (logs.length > 80) logs.pop();
  const el = $('logCode');
  if (el) el.textContent = logs.join('\n');
}

function showFeedback(id, text) {
  const el = $(id);
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('hidden', !text);
}

function visualState(s) {
  if (!s) return { vs: 'cool', hi: '#7cd4ff', sentence: connStatus.label };
  if (s.paused) return { vs: 'pause', hi: '#c3cad1', sentence: 'Paused' };
  const spF = localTargetF ?? s.setpointF;
  const want = (s.wanted === 'heating' || s.wanted === 'cooling') ? s.wanted : '';
  const waiting = want && want !== s.action && s.waitS > 0;
  if (waiting) {
    const label = want[0].toUpperCase() + want.slice(1);
    const mins = Math.max(1, Math.ceil(s.waitS / 60));
    if (s.mode === 'crash') return { vs: 'crash', hi: '#d8bcff', sentence: `${label} in ${mins} min` };
    return {
      vs: want === 'heating' ? 'heat' : 'cool',
      hi: want === 'heating' ? '#ffcf8a' : '#7cd4ff',
      sentence: `${label} in ${mins} min`,
    };
  }
  if (s.mode === 'crash') return { vs: 'crash', hi: '#d8bcff', sentence: `Cold crash · ${fmtTempF(spF)}°` };
  if (s.action === 'heating') return { vs: 'heat', hi: '#ffcf8a', sentence: `Heating to ${fmtTempF(spF)}°` };
  if (s.action === 'cooling') return { vs: 'cool', hi: '#7cd4ff', sentence: `Cooling to ${fmtTempF(spF)}°` };
  return { vs: 'cool', hi: '#7cd4ff', sentence: `Holding at ${fmtTempF(spF)}°` };
}

/* ---------------- SVG builders ---------------- */

function buildDialSvg(s, vs) {
  const cx = 140;
  const cy = 136;
  const r = 112;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const pt = (deg) => [cx + r * Math.cos(toRad(deg)), cy + r * Math.sin(toRad(deg))];
  const arc = (a0, a1) => {
    const [x0, y0] = pt(a0);
    const [x1, y1] = pt(a1);
    const large = Math.abs(a1 - a0) > 180 ? 1 : 0;
    return `M ${x0.toFixed(1)} ${y0.toFixed(1)} A ${r} ${r} 0 ${large} 1 ${x1.toFixed(1)} ${y1.toFixed(1)}`;
  };
  const clamp = (v) => Math.max(30, Math.min(80, v));
  const ang = (v) => 140 + ((clamp(v) - 30) / 50) * 260;

  const hasTemp = Boolean(s && s.tempValid);
  const spF = localTargetF ?? (s ? s.setpointF : 66);
  const aTgt = ang(spF);
  const [tx, ty] = pt(aTgt);

  let deltaArc = '';
  let curDot = '';
  if (hasTemp) {
    const aCur = ang(s.tempF);
    const [cxp, cyp] = pt(aCur);
    const lo = Math.min(aCur, aTgt);
    const hi = Math.max(aCur, aTgt);
    if (hi - lo > 1) {
      deltaArc = `<path d="${arc(lo, hi)}" fill="none" stroke="${escXml(vs.hi)}" stroke-width="6.5" stroke-linecap="round" opacity="0.88"/>`;
    }
    curDot = `<circle cx="${cxp.toFixed(1)}" cy="${cyp.toFixed(1)}" r="4.5" fill="#ffffff" opacity="0.65"/>`;
  }

  const modeLabel = s
    ? `${s.mode === 'crash' ? 'COLD CRASH' : 'FERMENT'}${s.paused ? ' · PAUSED' : ''}`
    : (activeBoard() ? activeBoard().id.toUpperCase() : 'NO BOARD');
  const tempText = hasTemp ? `${fmtTempF(s.tempF)}°` : (s && !s.tempValid ? 'NO PROBE' : '--.-°');
  const tempSize = (s && !s.tempValid) ? 34 : 64;

  const safeMode = escXml(modeLabel);
  const safeTemp = escXml(tempText);
  const safeSentence = escXml(vs.sentence);
  const safeHi = escXml(vs.hi);

  return `
    <svg viewBox="0 0 280 248" class="dial-svg" role="img" aria-label="Temperature ${safeTemp}, ${safeSentence}">
      <path d="${arc(140, 400)}" fill="none" stroke="rgba(255,255,255,0.11)" stroke-width="6.5" stroke-linecap="round"/>
      ${deltaArc}
      ${curDot}
      <circle cx="${tx.toFixed(1)}" cy="${ty.toFixed(1)}" r="8.5" fill="${safeHi}" stroke="#0b0e11" stroke-width="2.5"/>
      <text x="${cx}" y="76" text-anchor="middle" fill="rgba(255,255,255,0.58)" font-size="12" letter-spacing="1.4">${safeMode}</text>
      <text x="${cx}" y="146" text-anchor="middle" fill="#eef2f5" font-size="${tempSize}" font-weight="600" class="num">${safeTemp}</text>
      <text x="${cx}" y="176" text-anchor="middle" fill="${safeHi}" font-size="14" font-weight="500">${safeSentence}</text>
    </svg>
  `;
}

function formatSpan(ms) {
  if (!ms || ms <= 0) return '';
  const mins = ms / 60000;
  if (mins < 90) return `${Math.max(1, Math.round(mins))} min`;
  const hrs = mins / 60;
  if (hrs < 48) return `${hrs.toFixed(1)} h`;
  return `${(hrs / 24).toFixed(1)} d`;
}

function buildHistorySvg(samplesC, targetF, hi) {
  const w = 320;
  const h = 112;
  const padL = 42;
  const padR = 8;
  const padT = 12;
  const padB = 14;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const safeHi = escXml(hi);

  if (samplesC.length < 2) {
    return `<svg viewBox="0 0 ${w} ${h}" class="spark-svg" role="img" aria-label="Temperature history chart waiting for readings">
      <line x1="${padL}" y1="${(h / 2).toFixed(1)}" x2="${w - padR}" y2="${(h / 2).toFixed(1)}" stroke="rgba(255,255,255,0.14)" stroke-dasharray="4 4"/>
    </svg>`;
  }

  const samplesDisp = samplesC.map((c) => tempCToDisp(c));
  const targetDisp = targetF != null ? (isCelsius() ? fToC(targetF) : targetF) : null;
  const all = targetDisp != null ? [...samplesDisp, targetDisp] : samplesDisp;
  const rawMin = Math.min(...all);
  const rawMax = Math.max(...all);
  const pad = Math.max(isCelsius() ? 0.3 : 0.5, (rawMax - rawMin) * 0.14);
  const lo = rawMin - pad;
  const hiV = rawMax + pad;
  const span = hiV - lo || 1;

  const xOf = (i) => padL + (i / (samplesDisp.length - 1)) * plotW;
  const yOf = (v) => padT + (1 - (v - lo) / span) * plotH;

  const pts = samplesDisp.map((v, i) => `${xOf(i).toFixed(1)},${yOf(v).toFixed(1)}`);
  const lastX = xOf(samplesDisp.length - 1).toFixed(1);
  const lastY = yOf(samplesDisp[samplesDisp.length - 1]).toFixed(1);
  const baseY = (padT + plotH).toFixed(1);
  const area = `M ${padL},${baseY} L ${pts.join(' L ')} L ${lastX},${baseY} Z`;
  const ty = targetDisp != null ? yOf(targetDisp).toFixed(1) : null;
  const maxLabel = escXml(`${hiV.toFixed(1)}°`);
  const minLabel = escXml(`${lo.toFixed(1)}°`);

  return `
    <svg viewBox="0 0 ${w} ${h}" class="spark-svg" role="img" aria-label="Temperature history from ${minLabel} to ${maxLabel}">
      <defs>
        <linearGradient id="bdMist" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="${safeHi}" stop-opacity="0.28"/>
          <stop offset="100%" stop-color="${safeHi}" stop-opacity="0"/>
        </linearGradient>
      </defs>
      <line x1="${padL}" y1="${padT}" x2="${w - padR}" y2="${padT}" stroke="rgba(255,255,255,0.08)" stroke-width="1"/>
      <line x1="${padL}" y1="${baseY}" x2="${w - padR}" y2="${baseY}" stroke="rgba(255,255,255,0.1)" stroke-width="1"/>
      <text x="${padL - 5}" y="${padT + 4}" text-anchor="end" fill="rgba(255,255,255,0.55)" font-size="10" class="num">${maxLabel}</text>
      <text x="${padL - 5}" y="${Number(baseY) + 3}" text-anchor="end" fill="rgba(255,255,255,0.55)" font-size="10" class="num">${minLabel}</text>
      ${ty ? `<line x1="${padL}" y1="${ty}" x2="${w - padR}" y2="${ty}" stroke="rgba(255,255,255,0.28)" stroke-dasharray="4 4" stroke-width="1"/>` : ''}
      <path d="${area}" fill="url(#bdMist)"/>
      <polyline points="${pts.join(' ')}" fill="none" stroke="${safeHi}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
      <circle cx="${lastX}" cy="${lastY}" r="3.2" fill="${safeHi}"/>
    </svg>
  `;
}

/* ---------------- Connection lifecycle ---------------- */

function cancelRetry() {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
}

function disconnect() {
  cancelRetry();
  connGen += 1;
  if (transport) {
    transport.close();
    transport = null;
  }
}

function scheduleRetry(reason) {
  if (document.visibilityState === 'hidden') return false;
  const board = activeBoard();
  if (!board || board.id === 'demo-0001') return false;
  if (retryTimer) return true;
  if (retryCount >= RETRY_DELAYS_MS.length) return false;

  const delay = RETRY_DELAYS_MS[retryCount];
  retryCount += 1;
  const attempt = retryCount;
  connStatus = { kind: 'reconnecting', label: 'Reconnecting…' };
  appendLog(`${reason} — reconnecting in ${(delay / 1000).toFixed(1)} s (${attempt}/${RETRY_DELAYS_MS.length})…`);
  renderStatusPill();
  if (view === 'dial') renderDialArea();
  if (view === 'all') renderAllBoards();

  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (document.visibilityState === 'hidden') return;
    connectActive({ keepRetryCount: true });
  }, delay);
  return true;
}

function connectActive(opts = {}) {
  if (!opts.keepRetryCount) retryCount = 0;
  disconnect();
  const gen = ++connGen;
  const board = activeBoard();
  lastState = null;
  lastSettings = null;
  localTargetF = null;
  historySamplesC = [];
  historyMsPerSample = 0;
  historySyncing = false;
  liveFallbackC = [];
  msgCount = 0;
  tuningDirty = false;
  batchDirty = false;
  pendingResetId = 0;
  showFeedback('batchFeedback', '');
  showFeedback('tuningFeedback', '');
  showFeedback('resetFeedback', '');
  diag = {
    pathText: '–',
    pathLan: false,
    pathRelay: false,
    sig: '–',
    connectMs: null,
    rttMs: null,
    heap: null,
    heapMin: null,
    stack: null,
    up: null,
  };

  if (!board) {
    connStatus = { kind: 'idle', label: 'No board' };
    render();
    return;
  }

  const callbacks = {
    boardId: board.id,
    boardKey: board.key || '',
    broker: effectiveBroker(),
    useStun: query.get('stun') !== '0',
    onStatus: (kind, label) => {
      if (gen !== connGen) return;
      if (kind === 'connected') {
        cancelRetry();
        retryCount = 0;
      } else if (kind === 'auth') {
        cancelRetry();
        retryCount = 0;
        transport = null;
      } else if (kind === 'error' || kind === 'closed') {
        if (kind === 'closed' || (transport && transport.closed)) {
          transport = null;
        }
        if (scheduleRetry(label)) return;
      } else if (kind === 'signaling' && retryCount > 0 && label === 'Signaling…') {
        connStatus = { kind: 'reconnecting', label: 'Reconnecting…' };
        renderStatusPill();
        if (view === 'dial') renderDialArea();
        if (view === 'all') renderAllBoards();
        return;
      }
      connStatus = { kind, label };
      renderStatusPill();
      if (view === 'dial') renderDialArea();
      if (view === 'schedule') renderSchedule();
      if (view === 'all') renderAllBoards();
      if (view === 'settings') renderSettings();
    },
    onState: (s) => {
      if (gen !== connGen) return;
      lastState = s;
      msgCount += 1;
      if (typeof s.setpointF === 'number' && (localTargetF === null || performance.now() - lastNudgeAt > 1500)) {
        localTargetF = s.setpointF;
      }
      if (s.tempValid && typeof s.tempC === 'number') {
        liveFallbackC.push(s.tempC);
        if (liveFallbackC.length > 180) liveFallbackC.shift();
      }
      if (pendingResetId && s.resetId === pendingResetId) {
        pendingResetId = 0;
        tuningDirty = false;
        batchDirty = false;
        showFeedback('resetFeedback', 'Controller restored to factory defaults (Wi-Fi & pairing key intact).');
        appendLog(`Factory reset confirmed (reset_id=${s.resetId})`);
      }
      renderLive();
    },
    onSettings: (st) => {
      if (gen !== connGen) return;
      lastSettings = st;
      msgCount += 1;
      if (view === 'dial') renderDialArea();
      if (view === 'schedule') renderSchedule();
      if (view === 'settings') renderSettings();
      renderDiag();
    },
    onHistory: (chunk) => {
      if (gen !== connGen) return;
      msgCount += 1;
      if (chunk.reset) {
        historySamplesC = [...chunk.tempsC];
        historyMsPerSample = chunk.msPerSample || 0;
      } else {
        for (const c of chunk.tempsC) historySamplesC.push(c);
        if (historySamplesC.length > 720) {
          historySamplesC = historySamplesC.slice(historySamplesC.length - 720);
        }
        if (!historyMsPerSample && chunk.msPerSample) historyMsPerSample = chunk.msPerSample;
      }
      historySyncing = Boolean(chunk.more);
      if (view === 'dial') renderDialArea();
      renderDiag();
    },
    onDiag: (patch) => {
      if (gen !== connGen) return;
      diag = { ...diag, ...patch };
      renderDiag();
    },
    onLog: (line) => {
      if (gen !== connGen) return;
      appendLog(line);
    },
  };

  transport = board.id === 'demo-0001' ? new DemoTransport(callbacks) : new WebRtcTransport(callbacks);
  transport.connect();
  render();
}

function handleBackground() {
  const board = activeBoard();
  if (!board || board.id === 'demo-0001') return;
  if (!transport && !retryTimer) return;
  appendLog('App backgrounded — closing connection cleanly');
  disconnect();
  if (connStatus.kind !== 'auth') {
    connStatus = { kind: 'idle', label: 'Paused' };
    renderStatusPill();
    if (view === 'dial') renderDialArea();
    if (view === 'all') renderAllBoards();
  }
}

function handleForeground() {
  const board = activeBoard();
  if (!board || board.id === 'demo-0001') return;
  if (connStatus.kind === 'auth') return;
  if (connStatus.kind === 'reconnecting' && retryTimer) return;
  if (transport && !transport.closed && (connStatus.kind === 'connected' || connStatus.kind === 'signaling')) return;
  appendLog('App resumed — reconnecting…');
  connectActive();
}

function nudgeTarget(deltaStep) {
  if (!transport || !lastState) return;
  const isC = isCelsius();
  const base = localTargetF ?? lastState.setpointF;
  const clamped = Math.max(30, Math.min(80, base + deltaStep * (isC ? 0.9 : 0.5)));
  const nextF = isC ? Math.round(clamped * 10) / 10 : Math.round(clamped * 2) / 2;
  localTargetF = nextF;
  lastNudgeAt = performance.now();
  transport.setSetpoint(lastState.modeNum, fToC(nextF));
  appendLog(`Sent target ${fmtTempF(nextF)}${unitSym()}`);
  renderDialArea();
}

function selectMode(modeNum, paused) {
  if (!isConnectedReady()) return;
  localTargetF = null;
  transport.setMode(modeNum, paused);
  const label = paused ? 'Paused' : (modeNum === Mode.Crash ? 'Cold Crash' : 'Ferment');
  appendLog(`Sent mode: ${label}`);
}

/* ---------------- Rendering ---------------- */

function renderStatusPill() {
  const pill = $('statusPill');
  const txt = $('statusText');
  const cls = connStatus.kind === 'connected' ? 'ok'
    : (connStatus.kind === 'signaling' || connStatus.kind === 'reconnecting') ? 'warn'
      : (connStatus.kind === 'error' || connStatus.kind === 'auth') ? 'bad' : '';
  pill.className = `pill${cls ? ' ' + cls : ''}`;
  txt.textContent = connStatus.label;
}

function renderSwitcher() {
  const boards = getBoards();
  const cur = activeBoard();
  $('switcherName').textContent = cur ? cur.name : 'Select board';

  const list = $('switcherList');
  list.textContent = '';
  for (const b of boards) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'switcher-item';
    if (cur && b.id === cur.id) btn.setAttribute('aria-current', 'true');
    const left = document.createElement('span');
    left.textContent = b.name;
    const right = document.createElement('span');
    right.className = 'mute mono';
    right.textContent = b.id.slice(-4);
    btn.append(left, right);
    btn.addEventListener('click', () => {
      closeSwitcher();
      setActiveBoardId(b.id);
      view = 'dial';
      connectActive();
    });
    li.appendChild(btn);
    list.appendChild(li);
  }
}

function renderDialArea() {
  const board = activeBoard();
  const vs = visualState(lastState);
  document.body.dataset.vs = vs.vs;

  const empty = $('dialEmpty');
  const live = $('dialLive');
  if (!board) {
    empty.classList.remove('hidden');
    live.classList.add('hidden');
    return;
  }
  empty.classList.add('hidden');
  live.classList.remove('hidden');

  const batchPill = $('batchPill');
  if (lastState) {
    batchPill.textContent = `Day ${lastState.day || 1} · ${lastState.batch || 'Manual'}`;
  } else {
    batchPill.textContent = 'Connecting…';
  }

  const schedPill = $('schedPill');
  if (lastSettings && lastSettings.profile === 'schedule' && lastSettings.steps.length > 0) {
    const done = lastSettings.step === STEP_DONE || lastSettings.step >= lastSettings.steps.length;
    schedPill.textContent = done
      ? 'Schedule done'
      : `Step ${lastSettings.step + 1}/${lastSettings.steps.length}${lastSettings.overrideOn ? ' · override' : ''}`;
    schedPill.classList.remove('hidden');
  } else if (lastSettings && lastSettings.simulated) {
    schedPill.textContent = 'DEMO';
    schedPill.classList.remove('hidden');
  } else {
    schedPill.classList.add('hidden');
  }

  $('dialHero').innerHTML = buildDialSvg(lastState, vs);
  const spF = localTargetF ?? (lastState ? lastState.setpointF : null);
  $('targetVal').textContent = spF != null ? `${fmtTempF(spF)}${unitSym()}` : '--';
  const ready = isConnectedReady();
  $('btnMinus').disabled = !ready;
  $('btnPlus').disabled = !ready;

  const isPaused = Boolean(lastState && lastState.paused);
  const isCrash = Boolean(lastState && !isPaused && lastState.mode === 'crash');
  const isFerm = Boolean(lastState && !isPaused && lastState.mode !== 'crash');
  $('btnModeFerment').disabled = !ready;
  $('btnModeCrash').disabled = !ready;
  $('btnModePause').disabled = !ready;
  $('btnModeFerment').setAttribute('aria-pressed', String(isFerm));
  $('btnModeCrash').setAttribute('aria-pressed', String(isCrash));
  $('btnModePause').setAttribute('aria-pressed', String(isPaused));

  $('btnReconnect').textContent = (connStatus.kind === 'error' || connStatus.kind === 'auth') ? 'Retry connection' : 'Reconnect';

  const authBanner = $('authHelp');
  if (authBanner) {
    const isAuthErr = connStatus.kind === 'auth';
    authBanner.classList.toggle('hidden', !isAuthErr);
    if (isAuthErr) {
      $('authHelpText').textContent = connStatus.label === 'Auth denied'
        ? 'Pairing key was rejected by this board. Re-scan the QR code from USB Setup or another paired phone, or enter the updated key.'
        : 'This board requires a pairing key. Scan the QR code from USB Setup or another paired phone, or enter the key manually.';
    }
  }

  const samples = historySamplesC.length >= 2 ? historySamplesC : liveFallbackC;
  $('sparkWrap').innerHTML = buildHistorySvg(samples, spF, vs.hi);
  if (historySamplesC.length >= 2) {
    const spanText = formatSpan((historySamplesC.length - 1) * historyMsPerSample);
    const prefix = historySyncing ? 'Syncing… ' : '';
    const spanPart = spanText ? `${spanText} · ` : '';
    $('sparkMeta').textContent = `${prefix}${spanPart}${historySamplesC.length} pts · target ${spF != null ? fmtTempF(spF) + '°' : '–'}`;
  } else if (liveFallbackC.length >= 2) {
    $('sparkMeta').textContent = `${liveFallbackC.length} live pts · target ${spF != null ? fmtTempF(spF) + '°' : '–'}`;
  } else {
    $('sparkMeta').textContent = 'Waiting for history…';
  }
}

function renderSchedule() {
  const ready = isConnectedReady();
  const hasSettings = ready && Boolean(lastSettings);
  $('schedOfflineNote').classList.toggle('hidden', ready);
  $('schedDayMeta').textContent = lastState ? `Day ${lastState.day || 1}` : 'Day –';
  $('batchCurrent').textContent = lastState ? (lastState.batch || 'Manual') : '–';

  const batchInput = $('inBatchName');
  if (!batchDirty && document.activeElement !== batchInput && lastState) {
    batchInput.value = lastState.batch === 'Manual' ? '' : (lastState.batch || '');
  }
  $('btnSaveBatch').disabled = !ready;
  $('btnStartDay1').disabled = !ready;
  $('btnSyncClock').disabled = !ready;

  const steps = lastSettings ? lastSettings.steps : [];
  const isSched = Boolean(lastSettings && lastSettings.profile === 'schedule');
  $('btnProfileConstant').disabled = !hasSettings;
  $('btnProfileSchedule').disabled = !hasSettings || steps.length === 0;
  $('btnProfileConstant').setAttribute('aria-pressed', String(!isSched));
  $('btnProfileSchedule').setAttribute('aria-pressed', String(isSched));
  $('profileHint').textContent = steps.length === 0
    ? 'Add at least one step below to enable Schedule mode.'
    : (isSched ? 'Following fermentation schedule steps.' : 'Holding manual target on the dial.');
  $('overrideNote').classList.toggle('hidden', !(isSched && lastSettings && lastSettings.overrideOn));

  $('stepsCountLabel').textContent = `${steps.length} of ${MAX_STEPS} steps`;
  $('btnAddStep').disabled = !hasSettings || steps.length >= MAX_STEPS;

  const list = $('stepList');
  list.textContent = '';
  if (!steps.length) {
    const p = document.createElement('p');
    p.className = 'mute';
    p.textContent = hasSettings
      ? 'No schedule steps yet. Tap "+ Add step" to build a fermentation profile.'
      : 'Connect to load steps from the controller.';
    list.appendChild(p);
    return;
  }

  for (let i = 0; i < steps.length; i++) {
    const st = steps[i];
    const isActive = isSched && lastSettings.step === i;
    const card = document.createElement('div');
    card.className = 'step-card';
    if (isActive) card.setAttribute('aria-current', 'step');

    const info = document.createElement('div');
    info.className = 'step-info';

    const title = document.createElement('div');
    title.className = 'step-title num';
    const labelSpan = document.createElement('span');
    labelSpan.textContent = `Step ${i + 1} · ${fmtTempC(st.tempC)}${unitSym()}`;
    title.appendChild(labelSpan);
    if (isActive) {
      const badge = document.createElement('span');
      badge.className = 'step-badge';
      badge.textContent = lastSettings.overrideOn ? 'Override' : 'Active';
      title.appendChild(badge);
    }

    const sub = document.createElement('div');
    sub.className = 'mute num';
    sub.textContent = `Ramp ${st.rampH === 0 ? 'jump' : `${st.rampH} h`} · Hold ${st.holdH} h`;
    info.append(title, sub);

    const actions = document.createElement('div');
    actions.className = 'step-actions';

    const btnEdit = document.createElement('button');
    btnEdit.type = 'button';
    btnEdit.className = 'btn-ghost btn-sm';
    btnEdit.textContent = 'Edit';
    btnEdit.disabled = !hasSettings;
    btnEdit.setAttribute('aria-label', `Edit step ${i + 1}`);
    btnEdit.addEventListener('click', () => openStepDialog(i));

    const btnDel = document.createElement('button');
    btnDel.type = 'button';
    btnDel.className = 'btn-danger btn-sm';
    btnDel.textContent = '×';
    btnDel.disabled = !hasSettings;
    btnDel.setAttribute('aria-label', `Remove step ${i + 1}`);
    btnDel.addEventListener('click', () => removeScheduleStep(i));

    actions.append(btnEdit, btnDel);
    card.append(info, actions);
    list.appendChild(card);
  }
}

function renderDiag() {
  const pathEl = $('dPath');
  if (pathEl) {
    pathEl.textContent = diag.pathText;
    if (diag.pathLan) {
      const badge = document.createElement('strong');
      badge.style.color = 'var(--ok-hi)';
      badge.textContent = ' · LAN direct';
      pathEl.appendChild(badge);
    } else if (diag.pathRelay) {
      const badge = document.createElement('strong');
      badge.style.color = 'var(--bad)';
      badge.textContent = ' · relayed';
      pathEl.appendChild(badge);
    }
  }
  if ($('dSig')) $('dSig').textContent = diag.sig;
  if ($('dTtc')) $('dTtc').textContent = diag.connectMs != null ? `${diag.connectMs} ms` : '–';
  if ($('dRtt')) $('dRtt').textContent = diag.rttMs != null ? `${diag.rttMs} ms` : '–';
  if ($('dMsgs')) $('dMsgs').textContent = String(msgCount);
  if ($('dRam')) {
    $('dRam').textContent = diag.heap != null
      ? `${Math.round(diag.heap / 1024)} KB free (min ${Math.round((diag.heapMin ?? 0) / 1024)} KB), stack ${diag.stack ?? 0} B`
      : '–';
  }
}

function renderAllBoards() {
  const boards = getBoards();
  const cur = activeBoard();
  const box = $('allList');
  box.textContent = '';

  if (!boards.length) {
    const p = document.createElement('p');
    p.className = 'mute';
    p.textContent = 'No boards saved yet. Add a board ID or try the demo fermenter.';
    box.appendChild(p);
    return;
  }

  for (const b of boards) {
    const isCur = cur && b.id === cur.id;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'board-card';
    if (isCur && lastState) {
      const cardVs = visualState(lastState).vs;
      btn.style.setProperty('--card-s', `var(--${cardVs})`);
    }
    const top = document.createElement('div');
    top.className = 'row between';

    const left = document.createElement('div');
    const title = document.createElement('div');
    title.style.fontWeight = '600';
    title.textContent = b.name;
    const sub = document.createElement('div');
    sub.className = 'mute mono';
    sub.textContent = b.id;
    left.append(title, sub);

    const right = document.createElement('div');
    right.style.textAlign = 'right';
    const val = document.createElement('div');
    val.className = 'num';
    val.style.fontSize = '24px';
    val.style.fontWeight = '600';
    val.textContent = isCur && lastState && lastState.tempValid ? `${fmtTempF(lastState.tempF)}°` : 'Tap →';
    const st = document.createElement('div');
    st.className = 'mute';
    st.textContent = isCur ? connStatus.label : 'Saved';
    right.append(val, st);

    top.append(left, right);
    btn.appendChild(top);
    btn.addEventListener('click', () => {
      setActiveBoardId(b.id);
      view = 'dial';
      connectActive();
    });
    box.appendChild(btn);
  }
}

function populateTuningInputs() {
  if (!lastSettings) return;
  $('inHeatDiff').value = diffCToDisp(lastSettings.heatDiffC).toFixed(1);
  $('inCoolDiff').value = diffCToDisp(lastSettings.coolDiffC).toFixed(1);
  $('inHeatDelay').value = String(lastSettings.heatDelayS);
  $('inCoolDelay').value = String(lastSettings.coolDelayS);
  $('inCrashDefault').value = tempCToDisp(lastSettings.crashDefaultC).toFixed(1);
}

function renderSettings() {
  const sym = unitSym();
  $('btnUnits').textContent = isCelsius() ? '°C Celsius' : '°F Fahrenheit';
  $('lblHeatDiff').textContent = `Heat diff (${sym})`;
  $('lblCoolDiff').textContent = `Cool diff (${sym})`;
  $('lblCrashDefault').textContent = `Cold crash default (${sym})`;

  const ready = isConnectedReady();
  const hasSettings = ready && Boolean(lastSettings);
  const tuningFocused = $('tuningForm').contains(document.activeElement);
  if (hasSettings && !tuningDirty && !tuningFocused) {
    populateTuningInputs();
  }
  $('inHeatDiff').disabled = !hasSettings;
  $('inCoolDiff').disabled = !hasSettings;
  $('inHeatDelay').disabled = !hasSettings;
  $('inCoolDelay').disabled = !hasSettings;
  $('inCrashDefault').disabled = !hasSettings;
  $('btnSaveTuning').disabled = !hasSettings;
  $('btnFactoryReset').disabled = !ready;

  $('inBroker').value = effectiveBroker();
  const cur = activeBoard();
  $('curBoardRow').classList.toggle('hidden', !cur);
  if (cur) {
    $('curBoardLabel').textContent = `${cur.name} (${cur.id})`;
  }
  const hasKey = Boolean(cur && cur.key && isValidBoardKey(cur.key));
  const shareBtn = $('btnShareQr');
  if (shareBtn) {
    shareBtn.classList.toggle('hidden', !hasKey);
    shareBtn.disabled = !hasKey;
  }
}

function renderLive() {
  renderDialArea();
  renderDiag();
  if (view === 'schedule') renderSchedule();
  if (view === 'all') renderAllBoards();
  if (view === 'settings') renderSettings();
}

function render() {
  renderStatusPill();
  renderSwitcher();

  $('viewDial').classList.toggle('hidden', view !== 'dial');
  $('viewSchedule').classList.toggle('hidden', view !== 'schedule');
  $('viewAll').classList.toggle('hidden', view !== 'all');
  $('viewSettings').classList.toggle('hidden', view !== 'settings');

  document.querySelectorAll('.nav-tab').forEach((btn) => {
    if (btn.dataset.view === view) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });
  $('allCount').textContent = `Boards (${getBoards().length})`;

  if (view === 'dial') renderDialArea();
  if (view === 'schedule') renderSchedule();
  if (view === 'all') renderAllBoards();
  if (view === 'settings') renderSettings();
  renderDiag();
}

/* ---------------- Popover & Dialog helpers (with fallbacks per modern-web-guidance) ---------------- */

const switcherBtn = $('switcherBtn');
const switcherPopover = $('switcherPopover');
const hasPopover = Object.hasOwn(HTMLElement.prototype, 'popover');

function closeSwitcher() {
  if (hasPopover) {
    if (switcherPopover.matches(':popover-open')) switcherPopover.hidePopover();
  } else {
    switcherPopover.classList.add('hidden');
    switcherBtn.setAttribute('aria-expanded', 'false');
  }
}

if (hasPopover) {
  switcherPopover.addEventListener('toggle', (event) => {
    switcherBtn.setAttribute('aria-expanded', String(event.newState === 'open'));
  });
} else {
  switcherPopover.classList.add('hidden');
  switcherBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    const open = switcherPopover.classList.toggle('hidden') === false;
    switcherBtn.setAttribute('aria-expanded', String(open));
  });
  document.addEventListener('click', (event) => {
    if (!switcherPopover.classList.contains('hidden')
      && !switcherPopover.contains(event.target)
      && event.target !== switcherBtn) {
      closeSwitcher();
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeSwitcher();
  });
}

function installDialogBackdropFallback(dialog) {
  // Mandatory fallback for browsers without <dialog closedby="any"> (Safari)
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    dialog.addEventListener('click', (event) => {
      if (event.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      const inside = rect.top <= event.clientY && event.clientY <= rect.top + rect.height
        && rect.left <= event.clientX && event.clientX <= rect.left + rect.width;
      if (!inside) dialog.close();
    });
  }
}

const addDialog = $('addDialog');
const shareDialog = $('shareDialog');
const stepDialog = $('stepDialog');
const resetDialog = $('resetDialog');
installDialogBackdropFallback(addDialog);
installDialogBackdropFallback(shareDialog);
installDialogBackdropFallback(stepDialog);
installDialogBackdropFallback(resetDialog);

addDialog.addEventListener('close', () => {
  $('inBoardKey').value = '';
});

function openAddDialog(prefill = null, focusKey = false) {
  closeSwitcher();
  $('addDialogTitle').textContent = prefill ? 'Edit Board' : 'Add BrewDial Board';
  $('inBoardId').value = prefill ? prefill.id : '';
  $('inBoardId').readOnly = Boolean(prefill);
  $('inBoardName').value = prefill ? prefill.name : '';
  $('inBoardKey').value = '';
  $('inBoardKey').placeholder = (prefill && prefill.key)
    ? 'Saved (leave blank to keep)'
    : '43-char key from USB Setup';
  $('addErr').classList.add('hidden');
  $('addErr').textContent = '';
  addDialog.showModal();
  if (focusKey) $('inBoardKey').focus();
  else (prefill ? $('inBoardName') : $('inBoardId')).focus();
}

function openShareDialog(board) {
  if (!board || !board.key || !isValidBoardKey(board.key)) return;
  closeSwitcher();
  $('shareBoardMeta').textContent = `${board.name} · ${board.id}`;
  $('shareQrErr').classList.add('hidden');
  $('shareQrErr').textContent = '';
  const base = new URL('./', location.href).href;
  const shareUrl = `${base}#id=${encodeURIComponent(board.id)}&k=${encodeURIComponent(board.key)}`;
  try {
    drawQr($('shareQrCanvas'), shareUrl);
  } catch (err) {
    $('shareQrErr').textContent = `Could not generate QR code: ${err.message}`;
    $('shareQrErr').classList.remove('hidden');
  }
  shareDialog.showModal();
  $('btnCloseShare').focus();
}

function openStepDialog(idx) {
  if (!lastSettings) return;
  const existing = idx < lastSettings.steps.length ? lastSettings.steps[idx] : null;
  editingStepIdx = idx;
  $('stepDialogTitle').textContent = existing ? `Edit Step ${idx + 1}` : `Add Step ${idx + 1}`;
  $('lblStepTemp').textContent = `Target temperature (${unitSym()})`;
  const defaultTempC = existing ? existing.tempC : (lastState ? lastState.setpointFermC : fToC(66.0));
  $('inStepTemp').value = tempCToDisp(defaultTempC).toFixed(1);
  $('inStepRamp').value = String(existing ? existing.rampH : 0);
  $('inStepHold').value = String(existing ? existing.holdH : 48);
  $('stepErr').classList.add('hidden');
  $('stepErr').textContent = '';
  stepDialog.showModal();
  $('inStepTemp').focus();
}

function removeScheduleStep(idx) {
  if (!isConnectedReady() || !lastSettings) return;
  const steps = lastSettings.steps;
  if (idx < 0 || idx >= steps.length) return;
  for (let i = idx; i < steps.length - 1; i++) {
    const next = steps[i + 1];
    transport.setStep(i, next.tempC, next.rampH, next.holdH);
  }
  transport.setStepCount(steps.length - 1);
  appendLog(`Removed schedule step ${idx + 1}`);
}

/* ---------------- Wire events ---------------- */

$('btnMinus').addEventListener('click', () => nudgeTarget(-1));
$('btnPlus').addEventListener('click', () => nudgeTarget(+1));
$('btnReconnect').addEventListener('click', () => connectActive());

$('btnModeFerment').addEventListener('click', () => selectMode(Mode.Ferment, false));
$('btnModeCrash').addEventListener('click', () => selectMode(Mode.Crash, false));
$('btnModePause').addEventListener('click', () => {
  if (!lastState) return;
  selectMode(lastState.modeNum, !lastState.paused);
});

$('btnEmptyAdd').addEventListener('click', () => openAddDialog());
$('btnEmptyDemo').addEventListener('click', () => {
  upsertBoard('demo-0001', 'Demo Fermenter');
  view = 'dial';
  connectActive();
});
$('btnPopoverAdd').addEventListener('click', () => openAddDialog());
$('btnAllAdd').addEventListener('click', () => openAddDialog());
$('btnCancelAdd').addEventListener('click', () => addDialog.close());
$('btnCloseShare').addEventListener('click', () => shareDialog.close());
$('btnCancelStep').addEventListener('click', () => stepDialog.close());
$('btnCancelReset').addEventListener('click', () => resetDialog.close());

$('btnShareQr').addEventListener('click', () => {
  const cur = activeBoard();
  if (cur) openShareDialog(cur);
});
$('btnEnterKey').addEventListener('click', () => {
  const cur = activeBoard();
  if (cur) openAddDialog(cur, true);
});

$('addForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const id = $('inBoardId').value.trim();
  const name = $('inBoardName').value.trim();
  const key = $('inBoardKey').value.trim();
  if (!isValidBoardId(id)) {
    $('addErr').textContent = 'Board ID may only contain letters, numbers, hyphens, and underscores (1–64 chars).';
    $('addErr').classList.remove('hidden');
    $('inBoardId').focus();
    return;
  }
  if (key && !isValidBoardKey(key)) {
    $('addErr').textContent = 'Pairing key must be 43 base64url characters (letters, numbers, - and _).';
    $('addErr').classList.remove('hidden');
    $('inBoardKey').focus();
    return;
  }
  $('addErr').classList.add('hidden');
  const prevId = getActiveBoardId();
  upsertBoard(id, name, key);
  $('inBoardKey').value = '';
  addDialog.close();
  if (id === prevId && !key && transport && connStatus.kind !== 'auth') {
    render();
  } else {
    view = 'dial';
    connectActive();
  }
});

// Schedule & Batch events
$('inBatchName').addEventListener('input', () => {
  batchDirty = true;
  showFeedback('batchFeedback', '');
});

$('batchForm').addEventListener('submit', (e) => {
  e.preventDefault();
  if (!isConnectedReady()) return;
  const name = $('inBatchName').value.trim();
  const nowUnix = Math.floor(Date.now() / 1000);
  transport.setBatch(nowUnix, name);
  batchDirty = false;
  showFeedback('batchFeedback', `Batch "${name || 'Manual'}" sent to board.`);
  appendLog(`Sent batch "${name || 'Manual'}"`);
});

$('btnStartDay1').addEventListener('click', () => {
  if (!isConnectedReady()) return;
  transport.startDayCount();
  showFeedback('batchFeedback', 'Day count reset to Day 1.');
  appendLog('Sent StartDayCount');
});

$('btnSyncClock').addEventListener('click', () => {
  if (!isConnectedReady()) return;
  const nowUnix = Math.floor(Date.now() / 1000);
  transport.setClock(nowUnix);
  showFeedback('batchFeedback', 'Board clock synced to this device.');
  appendLog(`Sent SetClock (${nowUnix})`);
});

$('btnProfileConstant').addEventListener('click', () => {
  if (!isConnectedReady()) return;
  transport.setProfile(Profile.Constant);
  appendLog('Sent profile: Constant');
});

$('btnProfileSchedule').addEventListener('click', () => {
  if (!isConnectedReady() || !lastSettings || lastSettings.steps.length === 0) return;
  transport.setProfile(Profile.Schedule);
  appendLog('Sent profile: Schedule');
});

$('btnAddStep').addEventListener('click', () => {
  if (!lastSettings || lastSettings.steps.length >= MAX_STEPS) return;
  openStepDialog(lastSettings.steps.length);
});

$('stepForm').addEventListener('submit', (e) => {
  e.preventDefault();
  if (!isConnectedReady() || editingStepIdx === null) return;
  const rawTemp = parseFloat($('inStepTemp').value);
  const rampH = parseInt($('inStepRamp').value, 10);
  const holdH = parseInt($('inStepHold').value, 10);
  const tempC = dispTempToC(rawTemp);
  if (!Number.isFinite(tempC) || tempC < -10 || tempC > 40) {
    $('stepErr').textContent = isCelsius()
      ? 'Temperature must be between -10.0 and 40.0 °C.'
      : 'Temperature must be between 14.0 and 104.0 °F.';
    $('stepErr').classList.remove('hidden');
    $('inStepTemp').focus();
    return;
  }
  if (!Number.isInteger(rampH) || rampH < 0 || rampH > 720) {
    $('stepErr').textContent = 'Ramp hours must be an integer between 0 and 720.';
    $('stepErr').classList.remove('hidden');
    $('inStepRamp').focus();
    return;
  }
  if (!Number.isInteger(holdH) || holdH < 1 || holdH > 2160) {
    $('stepErr').textContent = 'Hold hours must be an integer between 1 and 2160.';
    $('stepErr').classList.remove('hidden');
    $('inStepHold').focus();
    return;
  }
  $('stepErr').classList.add('hidden');
  transport.setStep(editingStepIdx, tempC, rampH, holdH);
  appendLog(`Sent step ${editingStepIdx + 1}: ${fmtTempC(tempC)}${unitSym()} (ramp ${rampH}h, hold ${holdH}h)`);
  stepDialog.close();
});

// Settings & Tuning events
$('btnUnits').addEventListener('click', () => {
  const next = isCelsius() ? 'F' : 'C';
  setUnits(next);
  tuningDirty = false;
  if (isConnectedReady()) {
    transport.setUnits(next === 'C');
    appendLog(`Synced board units to °${next}`);
  }
  render();
});

for (const id of ['inHeatDiff', 'inCoolDiff', 'inHeatDelay', 'inCoolDelay', 'inCrashDefault']) {
  $(id).addEventListener('input', () => {
    tuningDirty = true;
    $('tuningErr').classList.add('hidden');
    showFeedback('tuningFeedback', '');
  });
}

$('tuningForm').addEventListener('submit', (e) => {
  e.preventDefault();
  if (!isConnectedReady() || !lastSettings) return;
  const hDiffC = dispDiffToC(parseFloat($('inHeatDiff').value));
  const cDiffC = dispDiffToC(parseFloat($('inCoolDiff').value));
  const hDelay = parseInt($('inHeatDelay').value, 10);
  const cDelay = parseInt($('inCoolDelay').value, 10);
  const crashC = dispTempToC(parseFloat($('inCrashDefault').value));

  const hDiffCC = toCC(hDiffC);
  const cDiffCC = toCC(cDiffC);
  const crashCC = toCC(crashC);

  if (!Number.isFinite(hDiffC) || hDiffCC < 5 || hDiffCC > 500) {
    $('tuningErr').textContent = isCelsius()
      ? 'Heat diff must be between 0.05 and 5.00 °C.'
      : 'Heat diff must be between 0.1 and 9.0 °F.';
    $('tuningErr').classList.remove('hidden');
    $('inHeatDiff').focus();
    return;
  }
  if (!Number.isFinite(cDiffC) || cDiffCC < 5 || cDiffCC > 500) {
    $('tuningErr').textContent = isCelsius()
      ? 'Cool diff must be between 0.05 and 5.00 °C.'
      : 'Cool diff must be between 0.1 and 9.0 °F.';
    $('tuningErr').classList.remove('hidden');
    $('inCoolDiff').focus();
    return;
  }
  if (!Number.isInteger(hDelay) || hDelay < 0 || hDelay > 3600) {
    $('tuningErr').textContent = 'Heat delay must be between 0 and 3600 seconds.';
    $('tuningErr').classList.remove('hidden');
    $('inHeatDelay').focus();
    return;
  }
  if (!Number.isInteger(cDelay) || cDelay < 0 || cDelay > 3600) {
    $('tuningErr').textContent = 'Cool delay must be between 0 and 3600 seconds.';
    $('tuningErr').classList.remove('hidden');
    $('inCoolDelay').focus();
    return;
  }
  if (!Number.isFinite(crashC) || crashCC < -500 || crashCC > 1500) {
    $('tuningErr').textContent = isCelsius()
      ? 'Cold crash default must be between -5.0 and 15.0 °C.'
      : 'Cold crash default must be between 23.0 and 59.0 °F.';
    $('tuningErr').classList.remove('hidden');
    $('inCrashDefault').focus();
    return;
  }

  $('tuningErr').classList.add('hidden');
  transport.setTuning(Tuning.HeatDiff, hDiffCC);
  transport.setTuning(Tuning.CoolDiff, cDiffCC);
  transport.setTuning(Tuning.HeatDelay, hDelay);
  transport.setTuning(Tuning.CoolDelay, cDelay);
  transport.setTuning(Tuning.CrashDefault, crashCC);
  tuningDirty = false;
  showFeedback('tuningFeedback', 'Tuning parameters saved to board.');
  appendLog(`Sent tuning: diff ${hDiffCC}/${cDiffCC} cC, delay ${hDelay}/${cDelay} s, crash ${crashCC} cC`);
});

$('btnFactoryReset').addEventListener('click', () => {
  if (!isConnectedReady()) return;
  resetDialog.showModal();
  $('btnCancelReset').focus();
});

$('btnConfirmReset').addEventListener('click', () => {
  if (!isConnectedReady()) {
    resetDialog.close();
    return;
  }
  let resetId = 1 + Math.floor(Math.random() * 65535);
  if (lastState && resetId === lastState.resetId) {
    resetId = (resetId % 65535) + 1;
  }
  pendingResetId = resetId;
  localTargetF = null;
  resetDialog.close();
  appendLog(`Sent FactoryReset (id=${resetId})`);
  showFeedback('resetFeedback', 'Factory reset sent to board…');
  transport.factoryReset(resetId);
});

$('btnSaveBroker').addEventListener('click', () => {
  const raw = $('inBroker').value.trim();
  if (raw && !setBroker(raw)) {
    $('brokerErr').textContent = 'Enter a valid wss:// WebSocket MQTT URL (ws:// allowed only on localhost).';
    $('brokerErr').classList.remove('hidden');
    return;
  }
  sessionBroker = '';
  if (!raw) setBroker('');
  $('brokerErr').classList.add('hidden');
  $('inBroker').value = getBroker();
  appendLog(`Signaling broker set to ${getBroker()}`);
  connectActive();
});

$('btnRenameCur').addEventListener('click', () => {
  const cur = activeBoard();
  if (cur) openAddDialog(cur);
});

$('btnRemoveCur').addEventListener('click', () => {
  const cur = activeBoard();
  if (!cur) return;
  disconnect();
  removeBoard(cur.id);
  connectActive();
});

document.querySelectorAll('.nav-tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    view = btn.dataset.view;
    render();
  });
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') handleBackground();
  else if (document.visibilityState === 'visible') handleForeground();
});
window.addEventListener('pagehide', handleBackground);
window.addEventListener('pageshow', (e) => {
  if (e.persisted) handleForeground();
});
window.addEventListener('hashchange', () => {
  if (importFromHash()) {
    view = 'dial';
    connectActive();
  }
});

// Boot
render();
const initialBoard = activeBoard();
if (initialBoard && (initialBoard.id === 'demo-0001' || document.visibilityState !== 'hidden')) {
  connectActive();
}
