# BrewDial PWA

Zero-build-step Progressive Web App for controlling one or more BrewDial ESP32-S3 control boards directly over LAN WebRTC (`host ↔ host`) using the binary `wire_v1` protocol (`proto/brewdial.proto`), paired with a desktop Web Serial USB setup companion.

## Hosted URLs (GitHub Pages)

Deployed automatically alongside the WASM dial harness from `.github/workflows/web-harness.yml`:

- **App:** `https://rhart.dev/brewtal/app/`
- **USB Setup & QR:** `https://rhart.dev/brewtal/app/setup.html`
- **Direct board link:** `https://rhart.dev/brewtal/app/#id=<board_id>&k=<43-char-key>`

## Structure

- `index.html`, `style.css`, `manifest.json`, `sw.js` — Installable smoked-glass PWA shell + offline asset cache (`brewdial-pwa-v4`; `/firmware/` binaries are explicitly excluded from SW caching).
- `js/wire_v1.js` — Zero-dependency `DataView` binary codec matching `lib/core/src/wire_v1.h` & `proto/brewdial.proto` 1:1 (verified byte-for-byte by `test/test_wire_js.mjs`).
- `js/app.js` — Multi-board switcher, live dial SVG, Ferment/Cold Crash/Pause mode selector, 12 h auto-scaled history chart, Schedule & Batch editor (up to 8 steps, Start Day 1, Sync Clock), Controller Tuning, Factory Reset, diagnostics, and QR sharing.
- `js/transport.js`, `js/mqtt.js` — WebRTC DataChannel (`brew`) transport with ~1.5 KB MQTT-over-WSS signaling handshake, HMAC-SHA256 challenge-response auth, JSON `ping`/`pong` diagnostics, and binary `wire_v1` telemetry/commands, plus full-parity `demo-0001` simulator.
- `js/store.js` — Local board list, active selection, pairing keys, units, and signaling broker settings.
- `setup.html`, `js/setup.js`, `js/flasher.js`, `js/qr.js`, `vendor/esptool-js/` — Desktop Web Serial (`@BD` JSON-lines) Wi-Fi onboarding over USB, one-click 4-region ESP32-S3 browser firmware installer (vendored Apache-2.0 `esptool-js`, SHA-256 pre-flash verification, NVS preservation by default), pairing key rotation, and offline QR code generator.

## Local Preview

Serve `pwa/` from any static HTTP server (ES modules require HTTP, not `file://`):

```powershell
npx --yes serve pwa -l 8765
```
