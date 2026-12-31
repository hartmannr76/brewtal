# BrewDial PWA

Zero-build-step Progressive Web App for controlling one or more BrewDial ESP32-S3 control boards directly over LAN WebRTC (`host ↔ host`), paired with a desktop Web Serial USB setup companion.

## Hosted URLs (GitHub Pages)

Deployed automatically alongside the WASM dial harness from `.github/workflows/web-harness.yml`:

- **App:** `https://rhart.dev/brewtal/app/`
- **USB Setup & QR:** `https://rhart.dev/brewtal/app/setup.html`
- **Direct board link:** `https://rhart.dev/brewtal/app/?id=<board_id>`

## Structure

- `index.html`, `style.css`, `manifest.json`, `sw.js` — Installable smoked-glass PWA shell + offline asset cache.
- `js/app.js` — Multi-board switcher, live dial SVG, target controls, session sparkline, diagnostics, and settings.
- `js/transport.js`, `js/mqtt.js` — WebRTC DataChannel (`brew`) transport with tiny ~1.5 KB MQTT-over-WSS signaling handshake (broker disconnects once direct LAN DataChannel opens), plus `demo-0001` simulator.
- `js/store.js` — Local board list, active selection, units, and signaling broker settings.
- `setup.html`, `js/setup.js`, `js/qr.js` — Desktop Web Serial (`@BD` JSON-lines) Wi-Fi onboarding over USB and offline QR code generator.

## Local Preview

Serve `pwa/` from any static HTTP server (ES modules require HTTP, not `file://`):

```powershell
npx --yes serve pwa -l 8765
```
