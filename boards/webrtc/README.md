# WebRTC + USB Serial Provisioning (`controller_devkit_webrtc`)

Adds direct-LAN WebRTC DataChannel connectivity (`third_party/libpeer` + `third_party/libsrtp`)
and `@BD` USB Web Serial Wi-Fi onboarding to `controller_devkit` on ESP32-S3 (works without PSRAM).

## Build & Flash

```powershell
& "$env:USERPROFILE\.platformio-pioarduino\penv\Scripts\pio.exe" run -e controller_devkit_webrtc
& "$env:USERPROFILE\.platformio-pioarduino\penv\Scripts\pio.exe" run -e controller_devkit_webrtc -t upload --upload-port COM7
```

## USB Web Serial Protocol (`@BD`, UART0 115200 8N1)

Send one JSON object per line (`\n`-terminated). Replies are single lines prefixed with `@BD `:

| Command | Example request | Reply |
|---|---|---|
| `info` | `{"cmd":"info"}` | `{"ok":true,"cmd":"info","app":"brewdial","ver":"0.1.0","id":"bd-00b483f4","wifi":"up","ssid":"...","ip":"192.168.1.x","signal":"up","pc":"new","heap":123456}` |
| `scan` | `{"cmd":"scan"}` | `{"ok":true,"cmd":"scan","networks":[{"ssid":"...","rssi":-45,"sec":true}]}` |
| `wifi` | `{"cmd":"wifi","ssid":"MyNet","pass":"secret"}` | Joins network, persists `wifi_ssid`/`wifi_pass` to the `"brew_wifi"` NVS namespace, starts signaling |
| `forget` | `{"cmd":"forget"}` | Disconnects signaling + Wi-Fi and clears saved credentials from `"brew_wifi"` |

Wi-Fi credentials live exclusively in NVS (never compiled in). On first boot after upgrading from
the spike firmware, existing credentials in `"brewdial"` are migrated once into `"brew_wifi"` so
`Controller::factoryReset()` cannot erase Wi-Fi configuration.

## WebRTC Signaling & DataChannel

- **Signaling:** MQTT-over-TLS (`mqtts://broker.emqx.io:8883` by default, overrideable via
  `-DBREW_SIGNAL_URL=\"mqtts://...\"`), JSON-RPC 2.0 on `/brewdial-spike/<board-id>/{invoke,result}`.
- **Direct LAN DataChannel:** Once the browser's DataChannel opens and sends its first message, the
  board disconnects from the MQTT broker to free TLS heap and streams JSON state every 1 s (plus
  immediately on setpoint changes). When the peer closes (DTLS `close_notify`, SCTP `ABORT`, or
  20 s idle timeout), the peer resets and re-registers on MQTT automatically for the next client.
- **DataChannel commands (client -> board):**
  - `{"ping": <ms>}` -> `{"pong": <ms>}`
  - `{"sp": <temp_f>}` (30.0–80.0 °F) -> injects `Command::setSetpoint` via `TeeControlPort`
