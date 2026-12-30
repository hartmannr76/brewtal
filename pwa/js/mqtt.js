/**
 * Minimal MQTT 3.1.1 client over WebSocket (QoS 0 only), zero external dependencies.
 * Used exclusively to exchange the ~1.5 KB WebRTC SDP offer/answer; closed immediately once
 * the direct LAN DataChannel opens.
 */

export class TinyMqtt {
  constructor(url, clientId) {
    this.url = url;
    this.clientId = clientId;
    this.buf = new Uint8Array(0);
    this.onmessage = null;
    this.onclose = null;
    this.ws = null;
    this.ping = null;
    this.connectTimer = null;
    this.onconnack = null;
    this.pktId = 1;
  }

  static encodeStr(s) {
    const b = new TextEncoder().encode(s);
    return [b.length >> 8, b.length & 0xff, ...b];
  }

  static encodeLen(n) {
    const out = [];
    do {
      let d = n % 128;
      n = Math.floor(n / 128);
      if (n > 0) d |= 128;
      out.push(d);
    } while (n > 0);
    return out;
  }

  send(type, body) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(new Uint8Array([type, ...TinyMqtt.encodeLen(body.length), ...body]));
  }

  connect(timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, arg) => {
        if (!settled) {
          settled = true;
          clearTimeout(this.connectTimer);
          this.connectTimer = null;
          fn(arg);
        }
      };

      this.connectTimer = setTimeout(() => {
        done(reject, new Error('Signaling broker timed out'));
        this.close();
      }, timeoutMs);

      try {
        this.ws = new WebSocket(this.url, ['mqtt']);
      } catch (err) {
        done(reject, err);
        return;
      }
      this.ws.binaryType = 'arraybuffer';
      this.ws.addEventListener('open', () => {
        const body = [...TinyMqtt.encodeStr('MQTT'), 4, 0x02, 0, 60, ...TinyMqtt.encodeStr(this.clientId)];
        this.send(0x10, body);
      });
      this.ws.addEventListener('error', () => done(reject, new Error('Signaling broker unreachable')));
      this.ws.addEventListener('close', () => {
        clearInterval(this.ping);
        this.ping = null;
        done(reject, new Error('Signaling connection closed before CONNACK'));
        if (this.onclose) this.onclose();
      });
      this.onconnack = (rc) => {
        if (rc === 0) done(resolve);
        else done(reject, new Error(`MQTT CONNACK rejected (${rc})`));
      };
      this.ws.addEventListener('message', (e) => {
        if (e.data instanceof ArrayBuffer) this.feed(new Uint8Array(e.data));
      });
      this.ping = setInterval(() => {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(new Uint8Array([0xc0, 0]));
      }, 30000);
    });
  }

  feed(chunk) {
    const merged = new Uint8Array(this.buf.length + chunk.length);
    merged.set(this.buf);
    merged.set(chunk, this.buf.length);
    this.buf = merged;

    for (;;) {
      if (this.buf.length < 2) return;
      let mult = 1;
      let len = 0;
      let i = 1;
      let d = 0;
      do {
        if (i >= this.buf.length) return;
        if (i > 4) {
          this.close();
          return;
        }
        d = this.buf[i++];
        len += (d & 127) * mult;
        mult *= 128;
      } while (d & 128);

      if (this.buf.length < i + len) return;
      const type = this.buf[0];
      const payload = this.buf.subarray(i, i + len);
      this.buf = this.buf.slice(i + len);

      const pkt = type >> 4;
      if (pkt === 2 && this.onconnack && payload.length >= 2) {
        this.onconnack(payload[1]);
      } else if (pkt === 3 && this.onmessage && payload.length >= 2) {
        const tl = (payload[0] << 8) | payload[1];
        const qos = (type >> 1) & 3;
        const off = 2 + tl + (qos ? 2 : 0);
        if (off > payload.length) continue;
        const topic = new TextDecoder().decode(payload.subarray(2, 2 + tl));
        this.onmessage(topic, new TextDecoder().decode(payload.subarray(off)));
      }
    }
  }

  subscribe(topic) {
    const id = this.pktId++;
    if (this.pktId > 0xffff) this.pktId = 1;
    this.send(0x82, [(id >> 8) & 0xff, id & 0xff, ...TinyMqtt.encodeStr(topic), 0]);
  }

  publish(topic, text) {
    this.send(0x30, [...TinyMqtt.encodeStr(topic), ...new TextEncoder().encode(text)]);
  }

  close() {
    clearTimeout(this.connectTimer);
    this.connectTimer = null;
    clearInterval(this.ping);
    this.ping = null;
    if (!this.ws) return;
    try {
      if (this.ws.readyState === WebSocket.OPEN) this.ws.send(new Uint8Array([0xe0, 0]));
      this.ws.close();
    } catch { /* ignore */ }
    this.ws = null;
  }
}
