/**
 * Board transports behind one small event interface:
 *   - WebRtcTransport: signaling-only MQTT handshake (~1.5 KB) -> direct LAN WebRTC DataChannel
 *     - Text JSON frames: hello/challenge/auth handshake & post-auth ping/pong (+ RAM/uptime diagnostics)
 *     - Binary ArrayBuffer frames (post-auth): wire_v1 State, Settings, HistoryChunk, and all 12 Commands
 *   - DemoTransport: in-browser FakePlant simulation with full schedule, tuning, 12h history, and 12 commands
 */

import { TinyMqtt } from './mqtt.js';
import {
  Action,
  MAX_HISTORY_CHUNK,
  MAX_STEPS,
  Mode,
  MsgType,
  Profile,
  Tuning,
  cToF,
  cmdFactoryReset,
  cmdRequestSync,
  cmdSetBatch,
  cmdSetClock,
  cmdSetMode,
  cmdSetProfile,
  cmdSetSetpoint,
  cmdSetStep,
  cmdSetStepCount,
  cmdSetTuning,
  cmdSetUnits,
  cmdStartDayCount,
  decodeMessage,
  encodeCommand,
  fToC,
  toCC,
} from './wire_v1.js';

const ACTION_NAMES = ['idle', 'cooling', 'heating'];
const MODE_NAMES = ['ferment', 'crash'];
const PROFILE_NAMES = ['constant', 'schedule'];

function normalizeState(s) {
  const modeNum = s.mode === Mode.Crash ? Mode.Crash : Mode.Ferment;
  const setpointC = modeNum === Mode.Crash ? s.setpointCrashC : s.setpointFermC;
  return {
    tempC: s.tempC,
    tempF: cToF(s.tempC),
    tempValid: Boolean(s.tempValid),
    setpointFermC: s.setpointFermC,
    setpointCrashC: s.setpointCrashC,
    setpointC,
    setpointF: cToF(setpointC),
    modeNum,
    mode: MODE_NAMES[modeNum] || 'ferment',
    action: ACTION_NAMES[s.action] || 'idle',
    wanted: ACTION_NAMES[s.wanted] || ACTION_NAMES[s.action] || 'idle',
    paused: Boolean(s.paused),
    celsius: Boolean(s.celsius),
    day: s.day ?? 1,
    batch: s.batch || 'Manual',
    waitS: s.waitS ?? 0,
    resetId: s.resetId ?? 0,
  };
}

function normalizeSettings(st) {
  const profileNum = st.profile === Profile.Schedule ? Profile.Schedule : Profile.Constant;
  return {
    heatDiffC: st.heatDiffC,
    coolDiffC: st.coolDiffC,
    heatDelayS: st.heatDelayS,
    coolDelayS: st.coolDelayS,
    crashDefaultC: st.crashDefaultC,
    profileNum,
    profile: PROFILE_NAMES[profileNum] || 'constant',
    step: st.step ?? 0,
    overrideOn: Boolean(st.overrideOn),
    simulated: Boolean(st.simulated),
    steps: (st.steps || []).map((step) => ({
      tempC: step.tempC,
      rampH: step.rampH,
      holdH: step.holdH,
    })),
  };
}

async function hmacSha256Hex(keyStr, msgStr) {
  if (!globalThis.crypto || !globalThis.crypto.subtle) {
    throw new Error('WebCrypto subtle API unavailable (HTTPS or localhost required)');
  }
  const enc = new TextEncoder();
  const cryptoKey = await globalThis.crypto.subtle.importKey(
    'raw',
    enc.encode(keyStr),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await globalThis.crypto.subtle.sign('HMAC', cryptoKey, enc.encode(msgStr));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, '0')).join('');
}

function waitIce(pc, maxMs) {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') return resolve();
    let done = false;
    let hostTimer = null;
    const onCand = (e) => {
      if (!e.candidate) return finish();
      if (!hostTimer && e.candidate.type === 'host') hostTimer = setTimeout(finish, 250);
    };
    const onState = () => {
      if (pc.iceGatheringState === 'complete') finish();
    };
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(maxTimer);
      clearTimeout(hostTimer);
      pc.removeEventListener('icecandidate', onCand);
      pc.removeEventListener('icegatheringstatechange', onState);
      resolve();
    };
    const maxTimer = setTimeout(finish, maxMs);
    pc.addEventListener('icecandidate', onCand);
    pc.addEventListener('icegatheringstatechange', onState);
  });
}

export class WebRtcTransport {
  constructor({
    boardId,
    boardKey = '',
    broker,
    useStun = true,
    onStatus,
    onState,
    onSettings,
    onHistory,
    onDiag,
    onLog,
  }) {
    this.boardId = boardId;
    this.boardKey = typeof boardKey === 'string' ? boardKey.trim() : '';
    this.broker = broker;
    this.useStun = useStun;
    this.onStatus = onStatus || (() => {});
    this.onState = onState || (() => {});
    this.onSettings = onSettings || (() => {});
    this.onHistory = onHistory || (() => {});
    this.onDiag = onDiag || (() => {});
    this.onLog = onLog || (() => {});

    this.mqtt = null;
    this.pc = null;
    this.dc = null;
    this.pingTimer = null;
    this.offerTimeout = null;
    this.offerRetryTimer = null;
    this.rpcId = 1 + Math.floor(Math.random() * 0x1fffffff);
    this.wireSeq = 1;
    this.tStart = 0;
    this.closed = false;
    this.authed = false;
    this.answerStarted = false;
    this.answerSent = false;
    this.sigSummary = '';
  }

  async connect() {
    this.closed = false;
    this.authed = false;
    this.answerStarted = false;
    this.answerSent = false;
    this.wireSeq = 1;
    this.tStart = performance.now();
    const base = `/brewdial-spike/${this.boardId}`;
    this.onStatus('signaling', 'Signaling…');
    this.onLog(`MQTT: connecting to ${this.broker}`);

    this.mqtt = new TinyMqtt(this.broker, 'pwa-' + Math.random().toString(16).slice(2, 10));
    this.mqtt.onclose = () => {
      this.onLog('MQTT: broker closed');
      if (!this.closed && !this.answerSent && (!this.dc || this.dc.readyState !== 'open')) {
        this.close();
        this.onStatus('error', 'Broker closed');
      }
    };

    try {
      await this.mqtt.connect();
    } catch (err) {
      if (this.closed) return;
      this.onLog(`MQTT error: ${err.message}`);
      this.close();
      this.onStatus('error', 'Broker unreachable');
      return;
    }
    if (this.closed) return;

    this.onLog(`MQTT: connected in ${Math.round(performance.now() - this.tStart)} ms`);
    this.mqtt.subscribe(`${base}/result`);

    this.pc = new RTCPeerConnection({
      iceServers: this.useStun ? [{ urls: 'stun:stun.l.google.com:19302' }] : [],
    });

    const attach = (ch) => {
      if (this.dc) return;
      this.dc = ch;
      ch.binaryType = 'arraybuffer';
      ch.addEventListener('open', () => {
        if (this.closed) return;
        this.authed = false;
        this.onStatus('signaling', 'Authenticating…');
        this.onLog(`DataChannel "${ch.label}" open (sid=${ch.id}), authenticating…`);
        this.sendJson({ hello: 1 });
      });
      ch.addEventListener('close', () => {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
        if (this.closed) return;
        this.onLog('DataChannel closed');
        this.close();
        this.onStatus('closed', 'DataChannel closed');
      });
      ch.addEventListener('message', async (ev) => {
        if (this.closed) return;

        // Binary wire_v1 frames (strictly post-auth)
        if (ev.data instanceof ArrayBuffer || ArrayBuffer.isView(ev.data)) {
          if (!this.authed) return;
          const dec = decodeMessage(ev.data);
          if (!dec.ok) {
            this.onLog(`wire_v1 decode error: ${dec.error}`);
            return;
          }
          if (dec.type === MsgType.State) this.onState(normalizeState(dec.state));
          else if (dec.type === MsgType.Settings) this.onSettings(normalizeSettings(dec.settings));
          else if (dec.type === MsgType.History) this.onHistory(dec.history);
          return;
        }

        if (typeof ev.data !== 'string') return;
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }

        if (typeof msg.challenge === 'string' && !this.authed) {
          if (!this.boardKey) {
            this.onLog('Pairing key required — scan the QR code from USB Setup or enter the key in Edit Board.');
            this.close();
            this.onStatus('auth', 'Pairing key required');
            return;
          }
          if (!/^[0-9a-f]{32}$/i.test(msg.challenge)) {
            this.onLog('Auth failed: invalid challenge format');
            this.close();
            this.onStatus('auth', 'Auth denied');
            return;
          }
          try {
            const mac = await hmacSha256Hex(this.boardKey, msg.challenge);
            if (this.closed) return;
            this.sendJson({ auth: mac });
            this.onLog('Challenge received, sent HMAC response');
          } catch (err) {
            if (this.closed) return;
            this.onLog(`Auth failed: ${err.message}`);
            this.close();
            this.onStatus('auth', 'Auth denied');
          }
          return;
        }

        if (msg.auth === 'ok') {
          if (this.authed) return;
          this.authed = true;
          clearTimeout(this.offerTimeout);
          this.offerTimeout = null;
          if (this.mqtt) {
            this.mqtt.close();
            this.mqtt = null;
          }
          const connectMs = Math.round(performance.now() - this.tStart);
          this.onStatus('connected', 'LAN direct');
          this.onDiag({ connectMs, sig: `${this.sigSummary} · broker closed` });
          this.onLog(`Authenticated in ${connectMs} ms (wire_v1 binary)`);
          this.inspectPath();
          this.sendJson({ ping: performance.now() });
          clearInterval(this.pingTimer);
          this.pingTimer = setInterval(() => {
            if (this.dc && this.dc.readyState === 'open') this.sendJson({ ping: performance.now() });
            this.inspectPath();
          }, 3000);
          return;
        }

        if (msg.auth === 'denied') {
          this.onLog('Authentication denied — re-scan the board QR code from USB Setup or another paired phone.');
          this.close();
          this.onStatus('auth', 'Auth denied');
          return;
        }

        if (!this.authed) return;

        if (msg.pong !== undefined) {
          const patch = { rttMs: Math.max(0, Math.round(performance.now() - msg.pong)) };
          if (typeof msg.heap === 'number') patch.heap = msg.heap;
          if (typeof msg.heap_min === 'number') patch.heapMin = msg.heap_min;
          if (typeof msg.stack === 'number') patch.stack = msg.stack;
          if (typeof msg.up === 'number') patch.up = msg.up;
          this.onDiag(patch);
        }
      });
    };

    this.pc.addEventListener('datachannel', (ev) => attach(ev.channel));
    this.pc.addEventListener('iceconnectionstatechange', () => {
      if (this.closed || !this.pc) return;
      const st = this.pc.iceConnectionState;
      this.onLog(`ICE: ${st}`);
      if (st === 'failed') {
        this.close();
        this.onStatus('error', 'ICE failed');
      } else if (st === 'disconnected') {
        this.onStatus('error', 'ICE disconnected');
      } else if ((st === 'connected' || st === 'completed') && this.authed && this.dc && this.dc.readyState === 'open') {
        this.onStatus('connected', 'LAN direct');
      }
    });

    const offerId = this.rpcId++;
    let answerId = null;
    this.mqtt.onmessage = async (_topic, text) => {
      if (this.closed || !this.pc) return;
      let msg;
      try { msg = JSON.parse(text); } catch { return; }
      if (msg.id === offerId && typeof msg.result === 'string') {
        if (this.answerStarted) return;
        this.answerStarted = true;
        clearInterval(this.offerRetryTimer);
        this.offerRetryTimer = null;
        this.onLog(`Offer received (${msg.result.length} B) after ${Math.round(performance.now() - this.tStart)} ms`);
        const cands = (msg.result.match(/a=candidate:[^\r\n]+/g) || []).map((c) => c.split(' ').slice(4, 8).join(' '));
        this.onLog(`Board candidates: ${cands.join(' | ') || 'none'}`);
        try {
          await this.pc.setRemoteDescription({ type: 'offer', sdp: msg.result });
          if (this.closed || !this.pc) return;
          attach(this.pc.createDataChannel('brew'));
          const localAns = await this.pc.createAnswer();
          if (this.closed || !this.pc) return;
          await this.pc.setLocalDescription(localAns);
          if (this.closed || !this.pc) return;
          await waitIce(this.pc, 2500);
          if (this.closed || !this.pc || !this.mqtt) return;
          const answer = this.pc.localDescription ? this.pc.localDescription.sdp : '';
          if (!answer) throw new Error('Missing local SDP answer');
          this.sigSummary = `offer ${msg.result.length} B + answer ${answer.length} B`;
          this.onDiag({ sig: this.sigSummary });
          answerId = this.rpcId++;
          this.mqtt.publish(`${base}/invoke`, JSON.stringify({
            jsonrpc: '2.0',
            id: answerId,
            method: 'answer',
            params: answer,
          }));
          this.answerSent = true;
          this.onLog(`Answer sent (${answer.length} B)`);
        } catch (err) {
          if (this.closed) return;
          this.onLog(`WebRTC error: ${err.message}`);
          this.close();
          this.onStatus('error', 'Handshake failed');
        }
      } else if (msg.error && ((msg.id === offerId && !this.answerStarted) || (answerId !== null && msg.id === answerId))) {
        this.onLog(`Board returned error: ${JSON.stringify(msg.error)}`);
        this.close();
        this.onStatus('error', 'Board busy');
      }
    };

    const sendOffer = () => {
      if (this.closed || this.answerStarted || this.authed || !this.mqtt) return;
      this.mqtt.publish(`${base}/invoke`, JSON.stringify({ jsonrpc: '2.0', id: offerId, method: 'offer' }));
    };

    this.onLog('Requesting SDP offer from board…');
    sendOffer();
    clearInterval(this.offerRetryTimer);
    this.offerRetryTimer = setInterval(() => {
      if (this.closed || this.answerStarted || this.authed || !this.mqtt) {
        clearInterval(this.offerRetryTimer);
        this.offerRetryTimer = null;
        return;
      }
      this.onLog('Re-requesting SDP offer from board…');
      sendOffer();
    }, 2000);
    this.offerTimeout = setTimeout(() => {
      if (!this.closed && !this.authed) {
        this.onLog('Timed out after 15 s — is the board powered on and connected to Wi-Fi?');
        this.close();
        this.onStatus('error', 'No answer');
      }
    }, 15000);
  }

  async inspectPath() {
    if (this.closed || !this.pc) return;
    try {
      const stats = await this.pc.getStats();
      if (this.closed || !this.pc) return;
      let pair = null;
      stats.forEach((r) => {
        if (r.type === 'transport' && r.selectedCandidatePairId) pair = stats.get(r.selectedCandidatePairId);
      });
      if (!pair) {
        stats.forEach((r) => {
          if (r.type === 'candidate-pair' && r.state === 'succeeded' && (r.nominated || r.selected)) pair = r;
        });
      }
      if (!pair) return;
      const l = stats.get(pair.localCandidateId);
      const r = stats.get(pair.remoteCandidateId);
      const kind = (c) => (c ? c.candidateType : '?');
      const addr = (c) => (c ? `${c.address || c.ip || '?'}:${c.port}` : '?');
      const lan = (kind(l) === 'host' && kind(r) === 'host') || (kind(r) === 'host' && kind(l) === 'prflx');
      this.onDiag({
        pathText: `${kind(l)} ↔ ${kind(r)} · board ${addr(r)}`,
        pathLan: lan,
        pathRelay: kind(l) === 'relay' || kind(r) === 'relay',
      });
    } catch { /* ignore */ }
  }

  sendJson(obj) {
    if (this.dc && this.dc.readyState === 'open') {
      this.dc.send(JSON.stringify(obj));
      return true;
    }
    return false;
  }

  sendCommand(cmd) {
    if (!this.authed || !this.dc || this.dc.readyState !== 'open') return false;
    const frame = encodeCommand(cmd, this.wireSeq++ & 0xffff);
    this.dc.send(frame);
    return true;
  }

  setSetpoint(modeNum, tempC) { return this.sendCommand(cmdSetSetpoint(modeNum, tempC)); }
  setMode(modeNum, paused) { return this.sendCommand(cmdSetMode(modeNum, paused)); }
  setUnits(celsius) { return this.sendCommand(cmdSetUnits(celsius)); }
  requestSync() { return this.sendCommand(cmdRequestSync()); }
  startDayCount() { return this.sendCommand(cmdStartDayCount()); }
  setTuning(tuning, value) { return this.sendCommand(cmdSetTuning(tuning, value)); }
  setProfile(profileNum) { return this.sendCommand(cmdSetProfile(profileNum)); }
  setStep(step, tempC, rampH, holdH) { return this.sendCommand(cmdSetStep(step, tempC, rampH, holdH)); }
  setStepCount(count) { return this.sendCommand(cmdSetStepCount(count)); }
  setClock(unixS) { return this.sendCommand(cmdSetClock(unixS)); }
  setBatch(startUnixS, name) { return this.sendCommand(cmdSetBatch(startUnixS, name)); }
  factoryReset(resetId) { return this.sendCommand(cmdFactoryReset(resetId)); }

  close() {
    this.closed = true;
    this.authed = false;
    clearTimeout(this.offerTimeout);
    this.offerTimeout = null;
    clearInterval(this.offerRetryTimer);
    this.offerRetryTimer = null;
    clearInterval(this.pingTimer);
    this.pingTimer = null;
    if (this.dc) { try { this.dc.close(); } catch { /* ignore */ } }
    if (this.pc) { try { this.pc.close(); } catch { /* ignore */ } }
    if (this.mqtt) {
      this.mqtt.onclose = null;
      this.mqtt.close();
    }
    this.dc = null;
    this.pc = null;
    this.mqtt = null;
  }
}

export class DemoTransport {
  constructor({ boardId, onStatus, onState, onSettings, onHistory, onDiag, onLog }) {
    this.boardId = boardId;
    this.onStatus = onStatus || (() => {});
    this.onState = onState || (() => {});
    this.onSettings = onSettings || (() => {});
    this.onHistory = onHistory || (() => {});
    this.onDiag = onDiag || (() => {});
    this.onLog = onLog || (() => {});
    this.timer = null;
    this.closed = false;
    this.up = 120;
    this.tickCount = 0;

    this._initDefaults(true);
    this._seedHistory();
  }

  _initDefaults(withDemoSchedule) {
    this.tempC = fToC(67.6);
    this.setpointFermC = fToC(66.0);
    this.setpointCrashC = fToC(34.0);
    this.mode = Mode.Ferment;
    this.paused = false;
    this.celsius = false;
    this.action = Action.Cooling;
    this.wanted = Action.Cooling;
    this.waitS = 0;
    this.day = withDemoSchedule ? 3 : 1;
    this.batch = withDemoSchedule ? 'West Coast IPA' : 'Manual';
    this.resetId = this.resetId || 0;

    this.settings = {
      heatDiffC: 0.28,
      coolDiffC: 0.28,
      heatDelayS: 180,
      coolDelayS: 180,
      crashDefaultC: fToC(34.0),
      profile: withDemoSchedule ? Profile.Schedule : Profile.Constant,
      step: 0,
      overrideOn: false,
      simulated: true,
      steps: withDemoSchedule
        ? [
            { tempC: fToC(66.0), rampH: 0, holdH: 96 },
            { tempC: fToC(70.0), rampH: 12, holdH: 48 },
            { tempC: fToC(34.0), rampH: 24, holdH: 72 },
          ]
        : [],
    };
  }

  _seedHistory() {
    // 73 points (72 intervals) @ 10 min/sample = exact 12.0 hours of realistic fermentation curve
    this.historyMsPerSample = 10 * 60 * 1000;
    this.historyC = [];
    for (let i = 0; i < 73; i++) {
      const t = i / 72;
      const baseF = 68.4 - t * 1.4 + Math.sin(i * 0.42) * 0.45 + Math.cos(i * 0.17) * 0.2;
      this.historyC.push(Math.round(fToC(baseF) * 100) / 100);
    }
    this.tempC = this.historyC[this.historyC.length - 1];
  }

  _emitState() {
    this.onState(
      normalizeState({
        tempC: this.tempC,
        setpointFermC: this.setpointFermC,
        setpointCrashC: this.setpointCrashC,
        mode: this.mode,
        action: this.action,
        paused: this.paused,
        celsius: this.celsius,
        tempValid: true,
        day: this.day,
        batch: this.batch,
        wanted: this.wanted,
        waitS: this.waitS,
        resetId: this.resetId,
      })
    );
  }

  _emitSettings() {
    this.onSettings(normalizeSettings(this.settings));
  }

  _emitFullHistory() {
    const total = this.historyC.length;
    for (let offset = 0; offset < total; offset += MAX_HISTORY_CHUNK) {
      const slice = this.historyC.slice(offset, offset + MAX_HISTORY_CHUNK);
      this.onHistory({
        reset: offset === 0,
        more: offset + MAX_HISTORY_CHUNK < total,
        msPerSample: this.historyMsPerSample,
        tempsC: slice,
      });
    }
  }

  _evaluate() {
    const spC = this.mode === Mode.Crash ? this.setpointCrashC : this.setpointFermC;
    if (this.paused) {
      this.wanted = Action.Idle;
      this.action = Action.Idle;
      this.waitS = 0;
      return;
    }
    if (this.wanted === Action.Idle) {
      if (this.tempC > spC + this.settings.coolDiffC) this.wanted = Action.Cooling;
      else if (this.tempC < spC - this.settings.heatDiffC) this.wanted = Action.Heating;
    } else if (this.wanted === Action.Cooling && this.tempC <= spC) {
      this.wanted = Action.Idle;
    } else if (this.wanted === Action.Heating && this.tempC >= spC) {
      this.wanted = Action.Idle;
    }
    this.action = this.wanted;
    this.waitS = 0;
  }

  connect() {
    this.closed = false;
    this.onStatus('connected', 'Demo · local');
    this.onDiag({
      pathText: 'in-browser simulator',
      pathLan: true,
      sig: 'none (demo)',
      connectMs: 12,
      rttMs: 1,
      heap: 97280,
      heapMin: 80896,
      stack: 10832,
      up: this.up,
    });
    this.onLog('Demo board started locally (wire_v1 parity)');

    this._evaluate();
    this._emitState();
    this._emitSettings();
    this._emitFullHistory();

    const tick = () => {
      if (this.closed) return;
      this.up += 1;
      this.tickCount += 1;
      this._evaluate();
      if (this.action === Action.Cooling) this.tempC -= 0.035;
      else if (this.action === Action.Heating) this.tempC += 0.035;
      else this.tempC += (fToC(69.0) - this.tempC) * 0.005;

      this._emitState();
      this.onDiag({ up: this.up });
      if (this.tickCount % 15 === 0) {
        const sample = Math.round(this.tempC * 100) / 100;
        this.historyC.push(sample);
        if (this.historyC.length > 144) this.historyC.shift();
        this.onHistory({
          reset: false,
          more: false,
          msPerSample: this.historyMsPerSample,
          tempsC: [sample],
        });
      }
    };
    this.timer = setInterval(tick, 1000);
  }

  setSetpoint(modeNum, tempC) {
    if (modeNum === Mode.Crash) {
      this.setpointCrashC = tempC;
    } else {
      this.setpointFermC = tempC;
      if (this.settings.profile === Profile.Schedule && this.settings.steps.length > 0) {
        this.settings.overrideOn = true;
        this._emitSettings();
      }
    }
    this._evaluate();
    this._emitState();
    return true;
  }

  setMode(modeNum, paused) {
    const nextMode = modeNum === Mode.Crash ? Mode.Crash : Mode.Ferment;
    if (nextMode === Mode.Crash && this.mode !== Mode.Crash) {
      this.setpointCrashC = this.settings.crashDefaultC;
    }
    this.mode = nextMode;
    this.paused = Boolean(paused);
    this._evaluate();
    this._emitState();
    return true;
  }

  setUnits(celsius) {
    this.celsius = Boolean(celsius);
    this._emitState();
    return true;
  }

  requestSync() {
    this._emitState();
    this._emitSettings();
    this._emitFullHistory();
    return true;
  }

  startDayCount() {
    this.day = 1;
    this._emitState();
    return true;
  }

  setTuning(tuning, value) {
    switch (tuning) {
      case Tuning.HeatDiff:
        if (value < 5 || value > 500) return false;
        this.settings.heatDiffC = value / 100;
        break;
      case Tuning.CoolDiff:
        if (value < 5 || value > 500) return false;
        this.settings.coolDiffC = value / 100;
        break;
      case Tuning.HeatDelay:
        if (value < 0 || value > 3600) return false;
        this.settings.heatDelayS = value;
        break;
      case Tuning.CoolDelay:
        if (value < 0 || value > 3600) return false;
        this.settings.coolDelayS = value;
        break;
      case Tuning.CrashDefault:
        if (value < -500 || value > 1500) return false;
        this.settings.crashDefaultC = value / 100;
        break;
      default:
        return false;
    }
    this._evaluate();
    this._emitSettings();
    this._emitState();
    return true;
  }

  setProfile(profileNum) {
    if (profileNum !== Profile.Constant && profileNum !== Profile.Schedule) return false;
    if (profileNum === Profile.Schedule && this.settings.steps.length === 0) return false;
    this.settings.profile = profileNum;
    if (profileNum === Profile.Schedule) {
      this.settings.step = 0;
      this.settings.overrideOn = false;
      this.setpointFermC = this.settings.steps[0].tempC;
    }
    this._evaluate();
    this._emitSettings();
    this._emitState();
    return true;
  }

  setStep(step, tempC, rampH, holdH) {
    if (step < 0 || step >= MAX_STEPS) return false;
    if (tempC < -10 || tempC > 40 || holdH < 1 || holdH > 24 * 90 || rampH < 0 || rampH > 24 * 30) return false;
    while (this.settings.steps.length <= step) {
      this.settings.steps.push({ tempC, rampH, holdH });
    }
    this.settings.steps[step] = { tempC: toCC(tempC) / 100, rampH, holdH };
    if (this.settings.profile === Profile.Schedule && this.settings.step === step && !this.settings.overrideOn) {
      this.setpointFermC = this.settings.steps[step].tempC;
    }
    this._evaluate();
    this._emitSettings();
    this._emitState();
    return true;
  }

  setStepCount(count) {
    if (count < 0 || count > this.settings.steps.length) return false;
    this.settings.steps = this.settings.steps.slice(0, count);
    if (count === 0 && this.settings.profile === Profile.Schedule) {
      this.settings.profile = Profile.Constant;
      this.settings.overrideOn = false;
    } else if (this.settings.step >= count && count > 0) {
      this.settings.step = count - 1;
    }
    this._evaluate();
    this._emitSettings();
    this._emitState();
    return true;
  }

  setClock(_unixS) {
    this.onLog('Demo clock synced');
    return true;
  }

  setBatch(_startUnixS, name) {
    const clean = cmdSetBatch(0, name).name;
    this.batch = clean || 'Manual';
    if (this.settings.steps.length > 0) {
      this.settings.profile = Profile.Schedule;
      this.settings.step = 0;
      this.settings.overrideOn = false;
      this.setpointFermC = this.settings.steps[0].tempC;
    }
    this._evaluate();
    this._emitSettings();
    this._emitState();
    return true;
  }

  factoryReset(resetId) {
    const id = resetId & 0xffff;
    if (!id || id === this.resetId) return false;
    const keepTemp = this.tempC;
    this.resetId = id;
    this._initDefaults(false);
    this.tempC = keepTemp;
    this._evaluate();
    this._emitSettings();
    this._emitState();
    return true;
  }

  close() {
    this.closed = true;
    clearInterval(this.timer);
    this.timer = null;
  }
}
