/**
 * Golden-byte parity & round-trip test for pwa/js/wire_v1.js against test/test_wire.cpp.
 * Run with: node test/test_wire_js.mjs
 */

import assert from 'node:assert/strict';
import {
  Action,
  CommandKind,
  DecodeError,
  MAX_STEPS,
  Mode,
  MsgType,
  Profile,
  Tuning,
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
  encodeHistory,
  encodeSettings,
  encodeState,
} from '../pwa/js/wire_v1.js';

function toHex(u8) {
  return Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join('');
}

function fromHex(h) {
  const clean = h.replace(/\s+/g, '');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function assertNear(actual, expected, eps = 1e-6, msg = '') {
  assert.ok(Math.abs(actual - expected) <= eps, `${msg} expected ${expected} ± ${eps}, got ${actual}`);
}

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`  [ok] ${name}`);
}

console.log('wire_v1.js golden-byte & round-trip tests:');

/* ---- 1. Exact golden vectors pinned in test/test_wire.cpp ---- */

test('codec_state_golden_v1 matches test/test_wire.cpp byte-for-byte', () => {
  const enc = encodeState(
    {
      tempC: 20.22,
      tempValid: true,
      setpointFermC: 18.89,
      setpointCrashC: 1.11,
      mode: Mode.Crash,
      paused: true,
      action: Action.Cooling,
      celsius: false,
      batch: 'IPA',
      day: 260,
      wanted: Action.Heating,
      waitS: 300,
      resetId: 513,
    },
    0x1234
  );
  const v1Original = '01013412' + 'e607' + '6107' + '6f00' + '010105' + '0401' + '03495041';
  const appended = '02' + '2c01' + '0102';
  assert.equal(toHex(enc), v1Original + appended);

  const dec = decodeMessage(enc);
  assert.equal(dec.ok, true);
  assert.equal(dec.type, MsgType.State);
  assert.equal(dec.seq, 0x1234);
  assertNear(dec.state.tempC, 20.22);
  assertNear(dec.state.setpointFermC, 18.89);
  assertNear(dec.state.setpointCrashC, 1.11);
  assert.equal(dec.state.mode, Mode.Crash);
  assert.equal(dec.state.action, Action.Cooling);
  assert.equal(dec.state.paused, true);
  assert.equal(dec.state.celsius, false);
  assert.equal(dec.state.tempValid, true);
  assert.equal(dec.state.day, 260);
  assert.equal(dec.state.batch, 'IPA');
  assert.equal(dec.state.wanted, Action.Heating);
  assert.equal(dec.state.waitS, 300);
  assert.equal(dec.state.resetId, 513);
});

test('codec_state_from_older_controller defaults missing #9..#11', () => {
  const old = fromHex('01013412 e607 6107 6f00 010105 0401 03495041');
  const dec = decodeMessage(old);
  assert.equal(dec.ok, true);
  assert.equal(dec.state.action, Action.Cooling);
  assert.equal(dec.state.wanted, Action.Cooling);
  assert.equal(dec.state.waitS, 0);
  assert.equal(dec.state.resetId, 0);
  assert.equal(dec.state.batch, 'IPA');
});

test('codec_command_and_history_golden_v1 match test/test_wire.cpp byte-for-byte', () => {
  const cmdBytes = encodeCommand(cmdSetSetpoint(Mode.Ferment, 18.5), 1);
  assert.equal(
    toHex(cmdBytes),
    '010201000100' + '3a07' + '00' + '00' + '00000000' + '00' + '0000' + '0000' + '00'
  );

  const histBytes = encodeHistory(
    {
      reset: true,
      more: false,
      msPerSample: 30 * 60 * 1000,
      tempsC: [-1.0, 2.5],
    },
    2
  );
  assert.equal(toHex(histBytes), '01030200' + '011e02' + '9cff' + 'fa00' + '0807' + '40771b00');
});

test('codec_settings_golden_v1 matches test/test_wire.cpp byte-for-byte', () => {
  const setBytes = encodeSettings(
    {
      heatDiffC: 0.28,
      coolDiffC: 0.56,
      heatDelayS: 120,
      coolDelayS: 600,
      crashDefaultC: -1.5,
      profile: Profile.Constant,
      step: 0,
      overrideOn: false,
      simulated: false,
      steps: [],
    },
    8
  );
  assert.equal(toHex(setBytes), '01040800' + '1c00' + '3800' + '7800' + '5802' + '6aff' + '00000000');

  const dec = decodeMessage(setBytes);
  assert.equal(dec.ok, true);
  assert.equal(dec.type, MsgType.Settings);
  assertNear(dec.settings.heatDiffC, 0.28);
  assertNear(dec.settings.coolDiffC, 0.56);
  assert.equal(dec.settings.heatDelayS, 120);
  assert.equal(dec.settings.coolDelayS, 600);
  assertNear(dec.settings.crashDefaultC, -1.5);
  assert.equal(decodeMessage(setBytes.subarray(0, 13)).error, DecodeError.BadPayload);
});

test('codec_history_ms_per_sample legacy fallbacks (#2 -> #5 -> #6)', () => {
  const enc = encodeHistory({ reset: true, more: false, msPerSample: 200, tempsC: [18.0] }, 0);
  assert.equal(enc[5], 0); // minutes = 0
  assert.equal(enc[9], 1); // seconds >= 1
  const dec = decodeMessage(enc);
  assert.equal(dec.ok, true);
  assert.equal(dec.history.msPerSample, 200);

  // Older controller: minutes only (no #5, no #6)
  const old = new Uint8Array([0x01, 0x03, 0x02, 0x00, 0x01, 0x01, 0x01, 0x08, 0x07]);
  assert.equal(decodeMessage(old).history.msPerSample, 60000);

  // Intermediate controller: seconds (no #6)
  const secs = new Uint8Array([0x01, 0x03, 0x02, 0x00, 0x01, 0x00, 0x01, 0x08, 0x07, 0x02, 0x00]);
  const ds = decodeMessage(secs);
  assert.equal(ds.ok, true);
  assert.equal(ds.history.msPerSample, 2000);
  assert.equal(ds.history.tempsC.length, 1);
  assertNear(ds.history.tempsC[0], 18.0);
});

/* ---- 2. Round-trip tests for all 12 Command kinds ---- */

test('round-trips all 12 Command kinds (including UTF-8 truncation & post-2038 Unix time)', () => {
  const cases = [
    {
      name: 'SetSetpoint',
      cmd: cmdSetSetpoint(Mode.Crash, 1.25),
      check: (c) => {
        assert.equal(c.kind, CommandKind.SetSetpoint);
        assert.equal(c.mode, Mode.Crash);
        assertNear(c.setpointC, 1.25);
      },
    },
    {
      name: 'SetMode',
      cmd: cmdSetMode(Mode.Crash, true),
      check: (c) => {
        assert.equal(c.kind, CommandKind.SetMode);
        assert.equal(c.mode, Mode.Crash);
        assert.equal(c.paused, true);
      },
    },
    {
      name: 'SetUnits',
      cmd: cmdSetUnits(true),
      check: (c) => {
        assert.equal(c.kind, CommandKind.SetUnits);
        assert.equal(c.celsius, true);
      },
    },
    {
      name: 'RequestSync',
      cmd: cmdRequestSync(),
      check: (c) => assert.equal(c.kind, CommandKind.RequestSync),
    },
    {
      name: 'StartDayCount',
      cmd: cmdStartDayCount(),
      check: (c) => assert.equal(c.kind, CommandKind.StartDayCount),
    },
    {
      name: 'SetTuning',
      cmd: cmdSetTuning(Tuning.CrashDefault, -150),
      check: (c) => {
        assert.equal(c.kind, CommandKind.SetTuning);
        assert.equal(c.tuning, Tuning.CrashDefault);
        assert.equal(c.value, -150);
      },
    },
    {
      name: 'SetProfile',
      cmd: cmdSetProfile(Profile.Schedule),
      check: (c) => {
        assert.equal(c.kind, CommandKind.SetProfile);
        assert.equal(c.value, Profile.Schedule);
      },
    },
    {
      name: 'SetStep',
      cmd: cmdSetStep(2, 20.5, 24, 48),
      check: (c) => {
        assert.equal(c.kind, CommandKind.SetStep);
        assert.equal(c.step, 2);
        assertNear(c.setpointC, 20.5);
        assert.equal(c.rampH, 24);
        assert.equal(c.holdH, 48);
      },
    },
    {
      name: 'SetStepCount',
      cmd: cmdSetStepCount(3),
      check: (c) => {
        assert.equal(c.kind, CommandKind.SetStepCount);
        assert.equal(c.value, 3);
      },
    },
    {
      name: 'SetClock (post-2038 u32)',
      cmd: cmdSetClock(0x80000010),
      check: (c) => {
        assert.equal(c.kind, CommandKind.SetClock);
        assert.equal(c.value >>> 0, 0x80000010);
      },
    },
    {
      name: 'SetBatch (UTF-8 safe <= 15 bytes)',
      cmd: cmdSetBatch(1795582800, 'Bärktoberfest GF'),
      check: (c) => {
        assert.equal(c.kind, CommandKind.SetBatch);
        assert.equal(c.value >>> 0, 1795582800);
        assert.equal(c.name, 'Bärktoberfest ');
      },
    },
    {
      name: 'FactoryReset',
      cmd: cmdFactoryReset(40000),
      check: (c) => {
        assert.equal(c.kind, CommandKind.FactoryReset);
        assert.equal(c.value, 40000);
      },
    },
  ];

  for (let i = 0; i < cases.length; i++) {
    const { cmd, check } = cases[i];
    const encoded = encodeCommand(cmd, i + 10);
    // Decode from ArrayBuffer slice (as RTCDataChannel delivers)
    const dec = decodeMessage(encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength));
    assert.equal(dec.ok, true);
    assert.equal(dec.type, MsgType.Command);
    assert.equal(dec.seq, i + 10);
    check(dec.command);
  }

  // Never split a multi-byte UTF-8 char at 15-byte boundary
  assert.equal(cmdSetBatch(0, '12345678901234ä').name, '12345678901234');
});

/* ---- 3. Full 8-step Settings & negative State round-trip ---- */

test('round-trips full 8-step Settings schedule and simulated flag', () => {
  const steps = [];
  for (let i = 0; i < MAX_STEPS; i++) {
    steps.push({ tempC: 18 + i, rampH: i * 24, holdH: 72 });
  }
  const enc = encodeSettings(
    {
      heatDiffC: 0.25,
      coolDiffC: 0.5,
      heatDelayS: 180,
      coolDelayS: 300,
      crashDefaultC: 1.11,
      profile: Profile.Schedule,
      step: 1,
      overrideOn: true,
      simulated: true,
      steps,
    },
    99
  );
  assert.ok(enc.length > 0 && enc.length < 100);
  const dec = decodeMessage(enc);
  assert.equal(dec.ok, true);
  assert.equal(dec.seq, 99);
  assert.equal(dec.settings.profile, Profile.Schedule);
  assert.equal(dec.settings.step, 1);
  assert.equal(dec.settings.overrideOn, true);
  assert.equal(dec.settings.simulated, true);
  assert.equal(dec.settings.steps.length, 8);
  assertNear(dec.settings.steps[7].tempC, 25.0);
  assert.equal(dec.settings.steps[7].rampH, 168);
  assert.equal(dec.settings.steps[3].holdH, 72);
  assert.equal(decodeMessage(enc.subarray(0, enc.length - 1)).error, DecodeError.BadPayload);
});

/* ---- 4. Error handling & forward compatibility ---- */

test('rejects bad frames and ignores appended trailing fields (forward compat)', () => {
  const enc = encodeCommand(cmdSetUnits(true), 0);
  assert.equal(decodeMessage(enc.subarray(0, 3)).error, DecodeError.TooShort);

  const badVer = enc.slice();
  badVer[0] = 2;
  assert.equal(decodeMessage(badVer).error, DecodeError.BadVersion);

  const badType = enc.slice();
  badType[1] = 99;
  assert.equal(decodeMessage(badType).error, DecodeError.UnknownType);

  assert.equal(decodeMessage(enc.subarray(0, 8)).error, DecodeError.BadPayload);

  // Unknown command kind 13 rejected
  const badKind = enc.slice();
  badKind[4] = 13;
  assert.equal(decodeMessage(badKind).error, DecodeError.BadPayload);

  // Appended trailing byte accepted
  const extended = new Uint8Array(enc.length + 1);
  extended.set(enc);
  extended[enc.length] = 0xab;
  const dec = decodeMessage(extended);
  assert.equal(dec.ok, true);
  assert.equal(dec.command.celsius, true);

  // FactoryReset truncated without #6 value rejected
  const reset = encodeCommand(cmdFactoryReset(77), 5);
  assert.equal(decodeMessage(reset.subarray(0, 9)).error, DecodeError.BadPayload);
});

console.log(`All ${passed} wire_v1.js tests passed.`);
