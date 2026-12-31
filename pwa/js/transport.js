/**
 * Board transports behind one small event interface:
 *   - WebRtcTransport: signaling-only MQTT handshake (~1.5 KB) -> direct LAN WebRTC DataChannel
 *   - DemoTransport:   in-browser FakePlant simulation so the PWA can be previewed without hardware
 *
 * Swapping from the spike JSON messages to wire_v1 binary frames (proto/brewdial.proto) or a
 * dedicated signaling backend is isolated to WebRtcTransport.
 */

import { TinyMqtt } from './mqtt.js';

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
  constructor({ boardId, boardKey = '', broker, useStun = true, onStatus, onState, onDiag, onLog }) {
    this.boardId = boardId;
    this.boardKey = typeof boardKey === 'string' ? boardKey.trim() : '';
    this.broker = broker;
    this.useStun = useStun;
    this.onStatus = onStatus || (() => {});
    this.onState = onState || (() => {});
    this.onDiag = onDiag || (() => {});
    this.onLog = onLog || (() => {});

    this.mqtt = null;
    this.pc = null;
    this.dc = null;
    this.pingTimer = null;
    this.offerTimeout = null;
    this.offerRetryTimer = null;
    this.rpcId = 1 + Math.floor(Math.random() * 0x1fffffff);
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
      ch.addEventListener('open', () => {
        if (this.closed) return;
        this.authed = false;
        this.onStatus('signaling', 'Authenticating…');
        this.onLog(`DataChannel "${ch.label}" open (sid=${ch.id}), authenticating…`);
        this.sendRaw({ hello: 1 });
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
            this.sendRaw({ auth: mac });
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
          this.onLog(`Authenticated in ${connectMs} ms`);
          this.inspectPath();
          this.sendRaw({ ping: performance.now() });
          clearInterval(this.pingTimer);
          this.pingTimer = setInterval(() => {
            if (this.dc && this.dc.readyState === 'open') this.sendRaw({ ping: performance.now() });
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
          this.onDiag({ rttMs: Math.max(0, Math.round(performance.now() - msg.pong)) });
          return;
        }
        this.onState(msg);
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

  sendRaw(obj) {
    if (this.dc && this.dc.readyState === 'open') {
      this.dc.send(JSON.stringify(obj));
      return true;
    }
    return false;
  }

  setSetpointF(tempF) {
    if (!this.authed) return false;
    return this.sendRaw({ sp: tempF });
  }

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
  constructor({ boardId, onStatus, onState, onDiag, onLog }) {
    this.boardId = boardId;
    this.onStatus = onStatus || (() => {});
    this.onState = onState || (() => {});
    this.onDiag = onDiag || (() => {});
    this.onLog = onLog || (() => {});
    this.timer = null;
    this.temp = 67.6;
    this.sp = 66.0;
    this.act = 'cooling';
    this.up = 120;
  }

  connect() {
    this.onStatus('connected', 'Demo · local');
    this.onDiag({
      pathText: 'in-browser simulator',
      pathLan: true,
      sig: 'none (demo)',
      connectMs: 12,
      rttMs: 1,
    });
    this.onLog('Demo board started locally');
    const tick = () => {
      this.up += 1;
      if (this.act === 'idle') {
        if (this.temp > this.sp + 0.5) this.act = 'cooling';
        else if (this.temp < this.sp - 0.5) this.act = 'heating';
      } else if (this.act === 'cooling' && this.temp <= this.sp) {
        this.act = 'idle';
      } else if (this.act === 'heating' && this.temp >= this.sp) {
        this.act = 'idle';
      }
      if (this.act === 'cooling') this.temp -= 0.06;
      else if (this.act === 'heating') this.temp += 0.06;
      else this.temp += (69.0 - this.temp) * 0.005;

      this.onState({
        id: this.boardId,
        t: Number(this.temp.toFixed(2)),
        v: 1,
        sp: this.sp,
        mode: 'ferment',
        paused: 0,
        act: this.act,
        want: this.act,
        wait: 0,
        heap: 97280,
        heap_min: 80896,
        stack: 10832,
        up: this.up,
      });
    };
    tick();
    this.timer = setInterval(tick, 1000);
  }

  setSetpointF(tempF) {
    this.sp = tempF;
    return true;
  }

  close() {
    clearInterval(this.timer);
    this.timer = null;
  }
}
