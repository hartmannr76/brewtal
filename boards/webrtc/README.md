# WebRTC + USB Serial Provisioning (`controller_devkit_webrtc*`)

Adds direct-LAN WebRTC DataChannel connectivity (`third_party/libpeer` + `third_party/libsrtp`)
and `@BD` USB Web Serial Wi-Fi onboarding to `controller_devkit` on ESP32-S3 (8 MB flash, works
without PSRAM).

## Environments

All three environments share `[controller_devkit_webrtc_base]` in `platformio.ini` (`default_8MB.csv`,
`BREW_WEBRTC=1`, `libpeer` + `libsrtp2`):

| PlatformIO Env | Web Flasher ID | Probe / Mode | Flags |
|---|---|---|---|
| `controller_devkit_webrtc` | `demo` | Demo (Simulated Fermenter, no probe required) | `BREW_DEMO=1`, `BREW_WEBRTC=1` |
| `controller_devkit_webrtc_ds18b20` | `ds18b20` | Real DS18B20 1-Wire probe on GPIO5 + relays | `BREW_WEBRTC=1` |
| `controller_devkit_webrtc_pt100` | `pt100` | Real 3-wire PT100 RTD on MAX31865 SPI + relays | `BREW_PROBE_MAX31865=1`, `BREW_WEBRTC=1` |

## Build & Flash

```powershell
# Build any variant (demo / ds18b20 / pt100):
& "$env:USERPROFILE\.platformio-pioarduino\penv\Scripts\pio.exe" run -e controller_devkit_webrtc
& "$env:USERPROFILE\.platformio-pioarduino\penv\Scripts\pio.exe" run -e controller_devkit_webrtc_ds18b20
& "$env:USERPROFILE\.platformio-pioarduino\penv\Scripts\pio.exe" run -e controller_devkit_webrtc_pt100

# Upload over USB serial:
& "$env:USERPROFILE\.platformio-pioarduino\penv\Scripts\pio.exe" run -e controller_devkit_webrtc -t upload --upload-port COM7
```

## Web Flasher Firmware Packaging (`tools/export_web_firmware.py`)

To package all three built variants for the browser Web Serial flasher (`pwa/setup.html`):

```powershell
& "$env:USERPROFILE\.platformio-pioarduino\penv\Scripts\python.exe" tools/export_web_firmware.py --out "$env:TEMP\bd_fw"
```

CLI options:
`python tools/export_web_firmware.py --out <outdir> [--pio-dir .pio/build] [--commit <sha>] [--version <ver>] [--boot-app0 <path>]`

### ESP32-S3 Flash Layout & NVS Preservation

`export_web_firmware.py` exports **4 discrete flash region binaries** per variant (and NEVER exports
the padded `0x0` `firmware.factory.bin` image) so updating or switching firmware variants in the
browser leaves the NVS partition untouched:

| Region | Offset | Size | Preserved on update? |
|---|---:|---:|---|
| `bootloader.bin` | `0x0` | ~20 KB (`<= 0x8000`) | Flashed |
| `partitions.bin` | `0x8000` | 3 KB (`<= 0x1000`) | Flashed |
| **`nvs` (`brew_wifi` + `brewdial`)** | **`0x9000`** | **20 KB (`0x5000`)** | **Untouched (preserves Wi-Fi & `pair_key`)** |
| `boot_app0.bin` (`otadata`) | `0xe000` | 8 KB (`0x2000`) | Flashed |
| `firmware.bin` (`app0`) | `0x10000` | ~1.1 MB (`<= 3.3 MB`) | Flashed |

The exporter parses the compiled `partitions.bin`, validates ESP32-S3 image headers (`0xE9`),
verifies zero overlap with `0x9000..0xdfff`, and writes SHA-256 checksums for every region into
`<outdir>/manifest.json` (`flashMode: "dio"`, `flashFreq: "80m"`, `flashSize: "8MB"`). Never commit
exported `.bin` files into git.

## USB Web Serial Protocol (`@BD`, UART0 115200 8N1)

Send one JSON object per line (`\n`-terminated). Replies are single lines prefixed with `@BD `:

| Command | Example request | Reply |
|---|---|---|
| `info` | `{"cmd":"info"}` | `{"ok":true,"cmd":"info","app":"brewdial","ver":"0.1.0","id":"bd-00b483f4","key":"<43-char base64url>","wifi":"up","ssid":"...","ip":"192.168.1.x","signal":"up","pc":"new","heap":123456}` |
| `scan` | `{"cmd":"scan"}` | `{"ok":true,"cmd":"scan","networks":[{"ssid":"...","rssi":-45,"sec":true}]}` |
| `wifi` | `{"cmd":"wifi","ssid":"MyNet","pass":"secret"}` | Joins network, persists `wifi_ssid`/`wifi_pass` to the `"brew_wifi"` NVS namespace, starts signaling |
| `forget` | `{"cmd":"forget"}` | Disconnects signaling + Wi-Fi and clears saved Wi-Fi credentials from `"brew_wifi"` (preserves `pair_key`) |
| `rotate_key` | `{"cmd":"rotate_key"}` | Generates a fresh 256-bit CSPRNG `pair_key` (43-char base64url), saves to `"brew_wifi"`, drops any active peer, replies `{"ok":true,"cmd":"rotate_key","key":"<new_key>"}` |

Wi-Fi credentials and the per-board 256-bit pairing key (`pair_key`) live exclusively in the
`"brew_wifi"` NVS namespace (never compiled in, never logged in serial/WLOG output, and isolated from
`Controller::factoryReset()`). On first boot without a valid 43-character base64url `pair_key`, the
board generates 32 CSPRNG bytes via `esp_fill_random`, encodes them as unpadded base64url, and
persists them to NVS.

## WebRTC Signaling & DataChannel

- **Signaling:** MQTT-over-TLS (`mqtts://broker.emqx.io:8883` by default, overrideable via
  `-DBREW_SIGNAL_URL=\"mqtts://...\"`), JSON-RPC 2.0 on `/brewdial-spike/<board-id>/{invoke,result}`.
- **Challenge-Response Auth (inside DTLS `brew` DataChannel):**
  1. Client opens the DataChannel and sends `{"hello":1}`.
  2. Board generates 16 CSPRNG bytes via `esp_fill_random` and replies `{"challenge":"<32 lowercase hex>"}`.
  3. Client computes `HMAC-SHA256(key = UTF-8(43-char pair_key), msg = UTF-8(32-char challenge))` and
     sends `{"auth":"<64 lowercase hex>"}`.
  4. Board verifies the digest in constant time via `mbedtls_md_hmac` and immediately clears the
     one-time challenge:
     - **Valid:** replies `{"auth":"ok"}`, drains any pre-auth history chunks, injects
       `Command::requestSync()` into `TeeControlPort` (so `Controller` immediately publishes fresh
       `State`, `Settings`, and full 12 h `HistoryChunk[]`), and disconnects from the MQTT broker to
       free ~20 KB of TLS heap.
     - **Invalid:** replies `{"auth":"denied"}` and resets the peer so signaling resumes immediately.
  - While unauthenticated, the board never streams `State`/`Settings`/`HistoryChunk`, never accepts
    `wire_v1` commands or `{"ping":...}`, and drops peers that fail to authenticate within **3 s**.
- **Direct LAN DataChannel (`wire_v1` Binary + JSON Control) & Fast Recovery:**
  - **Text JSON frames (`PPID_STRING` = 51):** strictly for `{"hello":1}` / `{"challenge":"..."}` /
    `{"auth":"..."}` / `{"auth":"ok"|"denied"}` and post-auth keepalive diagnostics
    `{"ping":<ms>}` -> `{"pong":<ms>,"heap":...,"heap_min":...,"stack":...,"up":...}`.
  - **Binary `wire_v1` frames (`PPID_BINARY` = 53, gated on `s_authed == true`):**
    - Outbound (board -> PWA): `brew::codec::encode()` frames for `State` (on change or every 1 s),
      `Settings` (on change / sync), and `HistoryChunk` (paced safely at 1 chunk per 10 ms to avoid
      flooding SCTP buffers).
    - Inbound (PWA -> board): `proto_ver == 1` frames decoded via `brew::codec::decode()` and
      injected into `TeeControlPort`, supporting all 12 `Command` kinds (`SetSetpoint`, `SetMode`,
      `SetUnits`, `RequestSync`, `StartDayCount`, `SetTuning`, `SetProfile`, `SetStep`,
      `SetStepCount`, `SetClock`, `SetBatch`, `FactoryReset`).
  - When the peer closes cleanly (DTLS `close_notify` / SCTP `ABORT`, e.g. when a mobile browser
    backgrounds the tab) or after an **8 s** idle timeout (PWA pings every 3 s), the peer resets and
    re-registers on MQTT immediately for the next client.
