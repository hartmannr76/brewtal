/**
 * BrewDial PWA main controller:
 *   - Multi-fermenter popover switcher (with non-popover fallback)
 *   - Smoked-glass dial + target +/- + live session history sparkline
 *   - All Boards overview + Settings/Diagnostics + native <dialog closedby="any"> modals
 */

import { drawQr } from './qr.js';
import {
  DEFAULT_BROKER,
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

// State
const query = new URLSearchParams(location.search);
const RETRY_DELAYS_MS = [1500, 3000, 5000];
let view = 'dial'; // dial | all | settings
let transport = null;
let connGen = 0;
let retryCount = 0;
let retryTimer = null;
let lastState = null;
let localTargetF = null;
let lastNudgeAt = 0;
let historyF = [];
let msgCount = 0;
let connStatus = { kind: 'idle', label: 'Idle' };
let diag = { pathText: '–', pathLan: false, pathRelay: false, sig: '–', connectMs: null, rttMs: null };
let logs = [];
const tBoot = performance.now();

// Seed board from URL fragment (#id=...&k=...) or query (?id=... / ?demo=1)
// ?broker= is session-only; never overwrites saved broker.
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

function fmtTemp(f) {
  if (typeof f !== 'number' || Number.isNaN(f)) return '--.-';
  return getUnits() === 'C' ? ((f - 32) * 5 / 9).toFixed(1) : f.toFixed(1);
}
function unitSym() { return getUnits() === 'C' ? '°C' : '°F'; }

function appendLog(line) {
  const stamp = ((performance.now() - tBoot) / 1000).toFixed(2).padStart(7);
  logs.unshift(`${stamp}  ${line}`);
  if (logs.length > 80) logs.pop();
  const el = $('logCode');
  if (el) el.textContent = logs.join('\n');
}

function visualState(s) {
  if (!s) return { vs: 'cool', hi: '#7cd4ff', sentence: connStatus.label };
  if (s.paused) return { vs: 'pause', hi: '#c3cad1', sentence: 'Paused' };
  const sp = localTargetF ?? s.sp;
  if (s.mode === 'crash') return { vs: 'crash', hi: '#d8bcff', sentence: `Cold crash · ${fmtTemp(sp)}°` };
  const want = (s.want === 'heating' || s.want === 'cooling') ? s.want : '';
  const waiting = want && want !== s.act && s.wait > 0;
  if (waiting) {
    const label = want[0].toUpperCase() + want.slice(1);
    return { vs: want === 'heating' ? 'heat' : 'cool', hi: want === 'heating' ? '#ffcf8a' : '#7cd4ff', sentence: `${label} in ${Math.ceil(s.wait / 60)} min` };
  }
  if (s.act === 'heating') return { vs: 'heat', hi: '#ffcf8a', sentence: `Heating to ${fmtTemp(sp)}°` };
  if (s.act === 'cooling') return { vs: 'cool', hi: '#7cd4ff', sentence: `Cooling to ${fmtTemp(sp)}°` };
  return { vs: 'cool', hi: '#7cd4ff', sentence: `Holding at ${fmtTemp(sp)}°` };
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

  const hasTemp = s && s.v;
  const spF = localTargetF ?? (s ? s.sp : 66);
  const aTgt = ang(spF);
  const [tx, ty] = pt(aTgt);

  let deltaArc = '';
  let curDot = '';
  if (hasTemp) {
    const aCur = ang(s.t);
    const [cxp, cyp] = pt(aCur);
    const lo = Math.min(aCur, aTgt);
    const hi = Math.max(aCur, aTgt);
    if (hi - lo > 1) {
      deltaArc = `<path d="${arc(lo, hi)}" fill="none" stroke="${vs.hi}" stroke-width="6.5" stroke-linecap="round" opacity="0.88"/>`;
    }
    curDot = `<circle cx="${cxp.toFixed(1)}" cy="${cyp.toFixed(1)}" r="4.5" fill="#ffffff" opacity="0.65"/>`;
  }

  const modeLine = s
    ? `${(s.mode || 'ferment').toUpperCase()}${s.paused ? ' · PAUSED' : ''}`
    : (activeBoard() ? activeBoard().id.toUpperCase() : 'NO BOARD');
  const tempText = hasTemp ? `${fmtTemp(s.t)}°` : (s && !s.v ? 'NO PROBE' : '--.-°');
  const tempSize = (s && !s.v) ? 34 : 64;

  const safeMode = escXml(modeLine);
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

function buildSparkSvg(samples, targetF, hi) {
  const w = 320;
  const h = 68;
  if (samples.length < 2) {
    return `<svg viewBox="0 0 ${w} ${h}" class="spark-svg" aria-hidden="true">
      <line x1="0" y1="${h / 2}" x2="${w}" y2="${h / 2}" stroke="rgba(255,255,255,0.14)" stroke-dasharray="4 4"/>
    </svg>`;
  }
  const all = targetF != null ? [...samples, targetF] : samples;
  const lo = Math.min(...all) - 0.6;
  const hiV = Math.max(...all) + 0.6;
  const yOf = (v) => h - 6 - ((v - lo) / (hiV - lo || 1)) * (h - 14);
  const pts = samples.map((v, i) => `${((i / (samples.length - 1)) * w).toFixed(1)},${yOf(v).toFixed(1)}`);
  const area = `M 0,${h} L ${pts.join(' L ')} L ${w},${h} Z`;
  const ty = targetF != null ? yOf(targetF).toFixed(1) : null;
  return `
    <svg viewBox="0 0 ${w} ${h}" class="spark-svg" aria-hidden="true">
      <defs>
        <linearGradient id="bdMist" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="${hi}" stop-opacity="0.28"/>
          <stop offset="100%" stop-color="${hi}" stop-opacity="0"/>
        </linearGradient>
      </defs>
      ${ty ? `<line x1="0" y1="${ty}" x2="${w}" y2="${ty}" stroke="rgba(255,255,255,0.22)" stroke-dasharray="4 4" stroke-width="1"/>` : ''}
      <path d="${area}" fill="url(#bdMist)"/>
      <polyline points="${pts.join(' ')}" fill="none" stroke="${hi}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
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
  localTargetF = null;
  historyF = [];
  msgCount = 0;
  diag = { pathText: '–', pathLan: false, pathRelay: false, sig: '–', connectMs: null, rttMs: null };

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
        // Non-retryable authentication failure — never spin in auto-retry loop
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
      if (view === 'all') renderAllBoards();
    },
    onState: (s) => {
      if (gen !== connGen) return;
      lastState = s;
      msgCount += 1;
      if (typeof s.sp === 'number' && (localTargetF === null || performance.now() - lastNudgeAt > 1500)) {
        localTargetF = s.sp;
      }
      if (s.v && typeof s.t === 'number') {
        historyF.push(s.t);
        if (historyF.length > 180) historyF.shift();
      }
      renderLive();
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
  const isC = getUnits() === 'C';
  const base = localTargetF ?? lastState.sp;
  const clamped = Math.max(30, Math.min(80, base + deltaStep * (isC ? 0.9 : 0.5)));
  const next = isC ? Math.round(clamped * 10) / 10 : Math.round(clamped * 2) / 2;
  localTargetF = next;
  lastNudgeAt = performance.now();
  transport.setSetpointF(next);
  appendLog(`Sent target ${fmtTemp(next)}${unitSym()}`);
  renderDialArea();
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

  $('dialHero').innerHTML = buildDialSvg(lastState, vs);
  const spF = localTargetF ?? (lastState ? lastState.sp : null);
  $('targetVal').textContent = spF != null ? `${fmtTemp(spF)}${unitSym()}` : '--';
  const ready = connStatus.kind === 'connected' && !!lastState;
  $('btnMinus').disabled = !ready;
  $('btnPlus').disabled = !ready;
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

  $('sparkWrap').innerHTML = buildSparkSvg(historyF, spF, vs.hi);
  $('sparkMeta').textContent = historyF.length > 1
    ? `${historyF.length} samples · target ${spF != null ? fmtTemp(spF) + '°' : '–'}`
    : 'Collecting live readings…';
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
    $('dRam').textContent = lastState && lastState.heap
      ? `${Math.round(lastState.heap / 1024)} KB free (min ${Math.round(lastState.heap_min / 1024)} KB), stack ${lastState.stack} B`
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
    val.textContent = isCur && lastState && lastState.v ? `${fmtTemp(lastState.t)}°` : 'Tap →';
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

function renderSettings() {
  $('btnUnits').textContent = getUnits() === 'C' ? '°C Celsius' : '°F Fahrenheit';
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
  if (view === 'all') renderAllBoards();
}

function render() {
  renderStatusPill();
  renderSwitcher();

  $('viewDial').classList.toggle('hidden', view !== 'dial');
  $('viewAll').classList.toggle('hidden', view !== 'all');
  $('viewSettings').classList.toggle('hidden', view !== 'settings');

  document.querySelectorAll('.nav-tab').forEach((btn) => {
    if (btn.dataset.view === view) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });
  $('allCount').textContent = `Boards (${getBoards().length})`;

  if (view === 'dial') renderDialArea();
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
installDialogBackdropFallback(addDialog);
installDialogBackdropFallback(shareDialog);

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

/* ---------------- Wire events ---------------- */

$('btnMinus').addEventListener('click', () => nudgeTarget(-1));
$('btnPlus').addEventListener('click', () => nudgeTarget(+1));
$('btnReconnect').addEventListener('click', () => connectActive());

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

$('btnUnits').addEventListener('click', () => {
  setUnits(getUnits() === 'C' ? 'F' : 'C');
  render();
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
