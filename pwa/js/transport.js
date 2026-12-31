/**
 * Board transports behind one small event interface:
 *   - WebRtcTransport: signaling-only MQTT handshake (~1.5 KB) -> direct LAN WebRTC DataChannel
 *   - DemoTransport:   in-browser FakePlant simulation so the PWA can be previewed without hardware
 *
 * Swapping from the spike JSON messages to wire_v1 binary frames (proto/brewdial.proto) or a
 * dedicated signaling backend is isolated to WebRtcTransport.
 */

import { TinyMqtt } from './mqtt.js';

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
  constructor({ boardId, broker, useStun = true, onStatus, onState, onDiag, onLog }) {
    this.boardId = boardId;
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
    this.rpcId = 1;
    this.tStart = 0;
    this.closed = false;
    this.answerStarted = false;
    this.answerSent = false;
    this.sigSummary = '';
  }

  async connect() {
    this.closed = false;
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
        clearTimeout(this.offerTimeout);
        this.onStatus('error', 'Broker closed');
      }
    };

    try {
      await this.mqtt.connect();
    } catch (err) {
      if (this.closed) return;
      this.onStatus('error', 'Broker unreachable');
      this.onLog(`MQTT error: ${err.message}`);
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
        clearTimeout(this.offerTimeout);
        const connectMs = Math.round(performance.now() - this.tStart);
        this.onStatus('connected', 'LAN direct');
        this.onDiag({ connectMs, sig: `${this.sigSummary} · broker closed` });
        this.onLog(`DataChannel "${ch.label}" open (sid=${ch.id}) in ${connectMs} ms`);
        this.sendRaw({ ping: performance.now() });
        this.inspectPath();
        this.pingTimer = setInterval(() => {
          if (this.dc && this.dc.readyState === 'open') this.sendRaw({ ping: performance.now() });
          this.inspectPath();
        }, 5000);
        if (this.mqtt) {
          this.mqtt.close();
          this.mqtt = null;
        }
      });
      ch.addEventListener('close', () => {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
        if (this.closed) return;
        this.onStatus('closed', 'Disconnected');
        this.onLog('DataChannel closed');
      });
      ch.addEventListener('message', (ev) => {
        if (this.closed) return;
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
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
      if (st === 'failed' || st === 'disconnected') {
        this.onStatus('error', `ICE ${st}`);
      } else if ((st === 'connected' || st === 'completed') && this.dc && this.dc.readyState === 'open') {
        this.onStatus('connected', 'LAN direct');
      }
    });

    const offerId = this.rpcId++;
    this.mqtt.onmessage = async (_topic, text) => {
      if (this.closed || !this.pc) return;
      let msg;
      try { msg = JSON.parse(text); } catch { return; }
      if (msg.id === offerId && typeof msg.result === 'string') {
        if (this.answerStarted) return;
        this.answerStarted = true;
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
          this.mqtt.publish(`${base}/invoke`, JSON.stringify({
            jsonrpc: '2.0',
            id: this.rpcId++,
            method: 'answer',
            params: answer,
          }));
          this.answerSent = true;
          this.onLog(`Answer sent (${answer.length} B)`);
        } catch (err) {
          if (this.closed) return;
          this.onStatus('error', 'Handshake failed');
          this.onLog(`WebRTC error: ${err.message}`);
        }
      } else if (msg.error) {
        clearTimeout(this.offerTimeout);
        this.onStatus('error', 'Board busy');
        this.onLog(`Board returned error: ${JSON.stringify(msg.error)}`);
      }
    };

    this.onLog('Requesting SDP offer from board…');
    this.mqtt.publish(`${base}/invoke`, JSON.stringify({ jsonrpc: '2.0', id: offerId, method: 'offer' }));
    this.offerTimeout = setTimeout(() => {
      if (!this.closed && (!this.dc || this.dc.readyState !== 'open')) {
        if (this.mqtt) {
          this.mqtt.onclose = null;
          this.mqtt.close();
          this.mqtt = null;
        }
        if (this.pc) {
          try { this.pc.close(); } catch { /* ignore */ }
          this.pc = null;
        }
        this.onStatus('error', 'No answer');
        this.onLog('Timed out after 15 s — is the board powered on and connected to Wi-Fi?');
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
    return this.sendRaw({ sp: tempF });
  }

  close() {
    this.closed = true;
    clearTimeout(this.offerTimeout);
    clearInterval(this.pingTimer);
    if (this.dc) { try { this.dc.close(); } catch { /* ignore */ } }
    if (this.pc) { try { this.pc.close(); } catch { /* ignore */ } }
    if (this.mqtt) this.mqtt.close();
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
