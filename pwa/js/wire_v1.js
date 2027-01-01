/**
 * Zero-dependency JavaScript codec for BrewDial wire format v1.
 * Matches lib/core/src/wire_v1.h, lib/core/src/codec.cpp, and proto/brewdial.proto 1:1.
 *
 * Every frame starts with: [proto_ver:u8][msg_type:u8][seq:u16 LE][payload...]
 * Temperatures are little-endian centi-degrees Celsius (i16).
 * Decoders ignore extra trailing bytes and default missing trailing fields.
 */

export const PROTO_VERSION = 1;
export const HEADER_SIZE = 4;
export const MAX_ENCODED = 128;
export const MAX_BATCH_BYTES = 15;
export const MAX_STEPS = 8;
export const STEP_DONE = 0xff;
export const MAX_HISTORY_CHUNK = 24;

export const MsgType = Object.freeze({
  State: 1,
  Command: 2,
  History: 3,
  Settings: 4,
});

export const Mode = Object.freeze({
  Ferment: 0,
  Crash: 1,
});
const MODE_COUNT = 2;

export const Action = Object.freeze({
  Idle: 0,
  Cooling: 1,
  Heating: 2,
});

export const Profile = Object.freeze({
  Constant: 0,
  Schedule: 1,
});
const PROFILE_COUNT = 2;

export const Tuning = Object.freeze({
  HeatDiff: 0,
  CoolDiff: 1,
  HeatDelay: 2,
  CoolDelay: 3,
  CrashDefault: 4,
});
const TUNING_COUNT = 5;

export const CommandKind = Object.freeze({
  SetSetpoint: 1,
  SetMode: 2,
  SetUnits: 3,
  RequestSync: 4,
  StartDayCount: 5,
  SetTuning: 6,
  SetProfile: 7,
  SetStep: 8,
  SetStepCount: 9,
  SetClock: 10,
  SetBatch: 11,
  FactoryReset: 12,
});

export const DecodeError = Object.freeze({
  Ok: 'ok',
  TooShort: 'too_short',
  BadVersion: 'bad_version',
  UnknownType: 'unknown_type',
  BadPayload: 'bad_payload',
});

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

export function cToF(c) {
  return (c * 9) / 5 + 32;
}

export function fToC(f) {
  return ((f - 32) * 5) / 9;
}

/** Round Celsius float to signed centi-°C i16, matching C++ std::lround + clamp. */
export function toCC(c) {
  if (!Number.isFinite(c)) return 0;
  const x = c * 100;
  const v = x >= 0 ? Math.floor(x + 0.5) : -Math.floor(-x + 0.5);
  if (v > 32767) return 32767;
  if (v < -32768) return -32768;
  return v | 0;
}

export function fromCC(cc) {
  return cc / 100;
}

/** Truncate a JS string to <= maxBytes UTF-8 bytes without splitting a multi-byte sequence. */
export function utf8Truncate(str, maxBytes = MAX_BATCH_BYTES) {
  const bytes = utf8Encoder.encode(String(str ?? ''));
  if (bytes.length <= maxBytes) return bytes;
  let n = maxBytes;
  while (n > 0 && (bytes[n] & 0xc0) === 0x80) n -= 1;
  return bytes.subarray(0, n);
}

class Writer {
  constructor(max = MAX_ENCODED) {
    this.buf = new Uint8Array(max);
    this.view = new DataView(this.buf.buffer);
    this.pos = 0;
    this.ok = true;
  }

  u8(v) {
    if (this.pos + 1 > this.buf.length) { this.ok = false; return; }
    this.buf[this.pos++] = v & 0xff;
  }

  u16(v) {
    if (this.pos + 2 > this.buf.length) { this.ok = false; return; }
    this.view.setUint16(this.pos, v & 0xffff, true);
    this.pos += 2;
  }

  i16(v) {
    if (this.pos + 2 > this.buf.length) { this.ok = false; return; }
    this.view.setInt16(this.pos, v, true);
    this.pos += 2;
  }

  u32(v) {
    if (this.pos + 4 > this.buf.length) { this.ok = false; return; }
    this.view.setUint32(this.pos, v >>> 0, true);
    this.pos += 4;
  }

  i32(v) {
    if (this.pos + 4 > this.buf.length) { this.ok = false; return; }
    this.view.setInt32(this.pos, v | 0, true);
    this.pos += 4;
  }

  bytes(arr) {
    if (this.pos + arr.length > this.buf.length) { this.ok = false; return; }
    this.buf.set(arr, this.pos);
    this.pos += arr.length;
  }

  finish() {
    if (!this.ok) throw new Error('wire_v1 frame exceeds MAX_ENCODED');
    return this.buf.slice(0, this.pos);
  }
}

class Reader {
  constructor(bytes) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.pos = 0;
  }

  has(k) {
    return this.pos + k <= this.bytes.byteLength;
  }

  u8() {
    if (!this.has(1)) return 0;
    return this.bytes[this.pos++];
  }

  u16() {
    const lo = this.u8();
    const hi = this.u8();
    return lo | (hi << 8);
  }

  i16() {
    const u = this.u16();
    return (u << 16) >> 16;
  }

  u32() {
    const lo = this.u16();
    const hi = this.u16();
    return (lo | (hi << 16)) >>> 0;
  }

  i32() {
    const lo = this.u16();
    const hi = this.u16();
    return (lo | (hi << 16)) | 0;
  }

  slice(n) {
    const out = this.bytes.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
}

function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  return null;
}

function writeHeader(w, msgType, seq) {
  w.u8(PROTO_VERSION);
  w.u8(msgType);
  w.u16(seq & 0xffff);
}

/* ---------------- Encoders ---------------- */

export function encodeState(s, seq = 0) {
  const w = new Writer();
  writeHeader(w, MsgType.State, seq);
  w.i16(toCC(s.tempC ?? 0));                                                      // #1
  w.i16(toCC(s.setpointFermC ?? 0));                                              // #2
  w.i16(toCC(s.setpointCrashC ?? 0));                                             // #3
  w.u8(s.mode ?? Mode.Ferment);                                                   // #4
  w.u8(s.action ?? Action.Idle);                                                  // #5
  w.u8((s.paused ? 1 : 0) | (s.celsius ? 2 : 0) | (s.tempValid ? 4 : 0));         // #6
  w.u16(s.day ?? 0);                                                              // #7
  const batchBytes = utf8Truncate(s.batch ?? '', MAX_BATCH_BYTES);                // #8
  w.u8(batchBytes.length);
  w.bytes(batchBytes);
  w.u8(s.wanted ?? s.action ?? Action.Idle);                                      // #9
  w.u16(s.waitS ?? 0);                                                            // #10
  w.u16(s.resetId ?? 0);                                                          // #11
  return w.finish();
}

export function encodeCommand(c, seq = 0) {
  const w = new Writer();
  writeHeader(w, MsgType.Command, seq);
  w.u8(c.kind ?? CommandKind.RequestSync);                                        // #1
  w.u8(c.mode ?? Mode.Ferment);                                                   // #2
  w.i16(toCC(c.setpointC ?? 0));                                                  // #3
  w.u8((c.paused ? 1 : 0) | (c.celsius ? 2 : 0));                                 // #4
  w.u8(c.tuning ?? Tuning.HeatDiff);                                              // #5
  w.i32(c.value ?? 0);                                                            // #6
  w.u8(c.step ?? 0);                                                              // #7
  w.u16(c.rampH ?? 0);                                                            // #8
  w.u16(c.holdH ?? 0);                                                            // #9
  const nameBytes = utf8Truncate(c.name ?? '', MAX_BATCH_BYTES);                  // #10
  w.u8(nameBytes.length);
  w.bytes(nameBytes);
  return w.finish();
}

export function encodeSettings(s, seq = 0) {
  const w = new Writer();
  writeHeader(w, MsgType.Settings, seq);
  w.u16(toCC(s.heatDiffC ?? 0) & 0xffff);                                         // #1
  w.u16(toCC(s.coolDiffC ?? 0) & 0xffff);                                         // #2
  w.u16(s.heatDelayS ?? 0);                                                       // #3
  w.u16(s.coolDelayS ?? 0);                                                       // #4
  w.i16(toCC(s.crashDefaultC ?? 0));                                              // #5
  const steps = Array.isArray(s.steps) ? s.steps.slice(0, MAX_STEPS) : [];
  w.u8(s.profile ?? Profile.Constant);                                            // #6
  w.u8(s.step ?? 0);                                                              // #7
  w.u8((s.overrideOn ? 1 : 0) | (s.simulated ? 2 : 0));                           // #8
  w.u8(steps.length);                                                             // #9
  for (let i = 0; i < steps.length; i++) w.i16(toCC(steps[i].tempC ?? 0));        // #10
  for (let i = 0; i < steps.length; i++) w.u16(steps[i].rampH ?? 0);              // #11
  for (let i = 0; i < steps.length; i++) w.u16(steps[i].holdH ?? 0);              // #12
  return w.finish();
}

export function encodeHistory(h, seq = 0) {
  const w = new Writer();
  writeHeader(w, MsgType.History, seq);
  const temps = Array.isArray(h.tempsC) ? h.tempsC.slice(0, MAX_HISTORY_CHUNK) : [];
  w.u8((h.reset ? 1 : 0) | (h.more ? 2 : 0));                                     // #1
  const ms = (h.msPerSample ?? 0) >>> 0;
  const min = Math.floor((ms + 30000) / 60000);
  w.u8(min > 255 ? 255 : min);                                                    // #2
  w.u8(temps.length);                                                             // #3
  for (let i = 0; i < temps.length; i++) w.i16(toCC(temps[i]));                   // #4
  let sec = Math.floor((ms + 500) / 1000);
  if (sec === 0 && ms > 0) sec = 1;
  w.u16(sec > 0xffff ? 0xffff : sec);                                             // #5
  w.u32(ms);                                                                      // #6
  return w.finish();
}

/* ---------------- Decoders ---------------- */

function decodeStatePayload(r) {
  if (!r.has(9)) return { ok: false, error: DecodeError.BadPayload };
  const tempC = fromCC(r.i16());
  const setpointFermC = fromCC(r.i16());
  const setpointCrashC = fromCC(r.i16());
  const mode = r.u8();
  const action = r.u8();
  if (mode >= MODE_COUNT || action > Action.Heating) {
    return { ok: false, error: DecodeError.BadPayload };
  }
  const f = r.u8();
  const paused = Boolean(f & 1);
  const celsius = Boolean(f & 2);
  const tempValid = Boolean(f & 4);
  const day = r.u16();
  const len = r.u8();
  if (len > MAX_BATCH_BYTES || !r.has(len)) {
    return { ok: false, error: DecodeError.BadPayload };
  }
  const batch = utf8Decoder.decode(r.slice(len));
  let wanted = action;
  if (r.has(1)) {
    wanted = r.u8();
    if (wanted > Action.Heating) return { ok: false, error: DecodeError.BadPayload };
  }
  const waitS = r.u16();
  const resetId = r.u16();
  return {
    ok: true,
    state: {
      tempC,
      setpointFermC,
      setpointCrashC,
      mode,
      action,
      paused,
      celsius,
      tempValid,
      day,
      batch,
      wanted,
      waitS,
      resetId,
    },
  };
}

function decodeCommandPayload(r) {
  if (!r.has(5)) return { ok: false, error: DecodeError.BadPayload };
  const kind = r.u8();
  if (kind < CommandKind.SetSetpoint || kind > CommandKind.FactoryReset) {
    return { ok: false, error: DecodeError.BadPayload };
  }
  const mode = r.u8();
  if (mode >= MODE_COUNT) return { ok: false, error: DecodeError.BadPayload };
  const setpointC = fromCC(r.i16());
  const f = r.u8();
  const paused = Boolean(f & 1);
  const celsius = Boolean(f & 2);

  let tuning = Tuning.HeatDiff;
  let value = 0;
  if (r.has(5)) {
    const t = r.u8();
    value = r.i32();
    if (t >= TUNING_COUNT) {
      if (kind === CommandKind.SetTuning) return { ok: false, error: DecodeError.BadPayload };
    } else {
      tuning = t;
    }
  } else if (
    kind === CommandKind.SetTuning ||
    kind === CommandKind.SetProfile ||
    kind === CommandKind.SetStepCount ||
    kind === CommandKind.SetClock ||
    kind === CommandKind.SetBatch ||
    kind === CommandKind.FactoryReset
  ) {
    return { ok: false, error: DecodeError.BadPayload };
  }

  let step = 0;
  let rampH = 0;
  let holdH = 0;
  if (r.has(5)) {
    step = r.u8();
    rampH = r.u16();
    holdH = r.u16();
  } else if (kind === CommandKind.SetStep || kind === CommandKind.SetBatch) {
    return { ok: false, error: DecodeError.BadPayload };
  }

  let name = '';
  if (r.has(1)) {
    const len = r.u8();
    if (len > MAX_BATCH_BYTES || !r.has(len)) return { ok: false, error: DecodeError.BadPayload };
    name = utf8Decoder.decode(r.slice(len));
  } else if (kind === CommandKind.SetBatch) {
    return { ok: false, error: DecodeError.BadPayload };
  }

  return {
    ok: true,
    command: { kind, mode, setpointC, paused, celsius, tuning, value, step, rampH, holdH, name },
  };
}

function decodeSettingsPayload(r) {
  if (!r.has(10)) return { ok: false, error: DecodeError.BadPayload };
  const heatDiffC = fromCC(r.i16());
  const coolDiffC = fromCC(r.i16());
  const heatDelayS = r.u16();
  const coolDelayS = r.u16();
  const crashDefaultC = fromCC(r.i16());

  let profile = Profile.Constant;
  let step = 0;
  let overrideOn = false;
  let simulated = false;
  const steps = [];

  if (r.has(4)) {
    const p = r.u8();
    if (p >= PROFILE_COUNT) return { ok: false, error: DecodeError.BadPayload };
    profile = p;
    step = r.u8();
    const fl = r.u8();
    overrideOn = Boolean(fl & 1);
    simulated = Boolean(fl & 2);
    const n = r.u8();
    if (n > MAX_STEPS || !r.has(n * 6)) return { ok: false, error: DecodeError.BadPayload };
    const temps = [];
    const ramps = [];
    const holds = [];
    for (let i = 0; i < n; i++) temps.push(fromCC(r.i16()));
    for (let i = 0; i < n; i++) ramps.push(r.u16());
    for (let i = 0; i < n; i++) holds.push(r.u16());
    for (let i = 0; i < n; i++) {
      steps.push({ tempC: temps[i], rampH: ramps[i], holdH: holds[i] });
    }
  }

  return {
    ok: true,
    settings: {
      heatDiffC,
      coolDiffC,
      heatDelayS,
      coolDelayS,
      crashDefaultC,
      profile,
      step,
      overrideOn,
      simulated,
      steps,
    },
  };
}

function decodeHistoryPayload(r) {
  if (!r.has(3)) return { ok: false, error: DecodeError.BadPayload };
  const f = r.u8();
  const reset = Boolean(f & 1);
  const more = Boolean(f & 2);
  const minutes = r.u8();
  const n = r.u8();
  if (n > MAX_HISTORY_CHUNK || !r.has(n * 2)) return { ok: false, error: DecodeError.BadPayload };
  const tempsC = [];
  for (let i = 0; i < n; i++) tempsC.push(fromCC(r.i16()));

  let msPerSample = minutes * 60000;
  if (r.has(2)) msPerSample = r.u16() * 1000;
  if (r.has(4)) msPerSample = r.u32();

  return {
    ok: true,
    history: { reset, more, msPerSample, tempsC },
  };
}

export function decodeMessage(input) {
  const bytes = toBytes(input);
  if (!bytes || bytes.byteLength < HEADER_SIZE) {
    return { ok: false, error: DecodeError.TooShort };
  }
  const r = new Reader(bytes);
  const ver = r.u8();
  if (ver !== PROTO_VERSION) return { ok: false, error: DecodeError.BadVersion };
  const type = r.u8();
  const seq = r.u16();

  let res;
  switch (type) {
    case MsgType.State:
      res = decodeStatePayload(r);
      return res.ok ? { ok: true, error: DecodeError.Ok, type, seq, state: res.state } : res;
    case MsgType.Command:
      res = decodeCommandPayload(r);
      return res.ok ? { ok: true, error: DecodeError.Ok, type, seq, command: res.command } : res;
    case MsgType.History:
      res = decodeHistoryPayload(r);
      return res.ok ? { ok: true, error: DecodeError.Ok, type, seq, history: res.history } : res;
    case MsgType.Settings:
      res = decodeSettingsPayload(r);
      return res.ok ? { ok: true, error: DecodeError.Ok, type, seq, settings: res.settings } : res;
    default:
      return { ok: false, error: DecodeError.UnknownType };
  }
}

/* ---------------- Command builders (mirroring brew::Command::*) ---------------- */

export const cmdSetSetpoint = (mode, setpointC) => ({ kind: CommandKind.SetSetpoint, mode, setpointC });
export const cmdSetMode = (mode, paused) => ({ kind: CommandKind.SetMode, mode, paused: Boolean(paused) });
export const cmdSetUnits = (celsius) => ({ kind: CommandKind.SetUnits, celsius: Boolean(celsius) });
export const cmdRequestSync = () => ({ kind: CommandKind.RequestSync });
export const cmdStartDayCount = () => ({ kind: CommandKind.StartDayCount });
export const cmdSetTuning = (tuning, value) => ({ kind: CommandKind.SetTuning, tuning, value: value | 0 });
export const cmdSetProfile = (profile) => ({ kind: CommandKind.SetProfile, value: profile | 0 });
export const cmdSetStep = (step, tempC, rampH, holdH) => ({
  kind: CommandKind.SetStep,
  step,
  setpointC: tempC,
  rampH,
  holdH,
});
export const cmdSetStepCount = (count) => ({ kind: CommandKind.SetStepCount, value: count | 0 });
export const cmdSetClock = (unixS) => ({ kind: CommandKind.SetClock, value: (unixS >>> 0) | 0 });
export const cmdSetBatch = (startUnixS, name) => ({
  kind: CommandKind.SetBatch,
  value: (startUnixS >>> 0) | 0,
  name: utf8Decoder.decode(utf8Truncate(name ?? '', MAX_BATCH_BYTES)),
});
export const cmdFactoryReset = (resetId) => ({ kind: CommandKind.FactoryReset, value: resetId & 0xffff });
