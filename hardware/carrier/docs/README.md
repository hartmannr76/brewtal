# Carrier board docs

The BrewDial carrier is a 100 x 100 mm, 2-layer board for an ESP32-S3-DevKitC-1 (in sockets) with two
mains relays. It mounts on the 1554NPL steel panel inside a Hammond 1554P2GY box. A routed slot splits the board into
three zones:

- **Mains zone** (left, board x < 48.5 mm): J1 mains in, F1/F2 fuses, RV1, the mains copper, and the AC/contact pins of
  PS1, K1 and K2. 120 VAC.
- **Isolation slot**: 2 mm wide (x 48.5-50.5, y 3-97), inside a 6 mm strip (x 46.5-52.5) where no copper is allowed.
  PS1, K1 and K2 straddle it.
- **Low-voltage zone** (right): +5V and +3V3, the DevKit, relay drivers, headers, test points.

Coordinates in these docs are layout mm. The board's top-left corner is (0, 0) and +y points down, the same frame
as [../README.md](../README.md).

| File | What |
| --- | --- |
| [block-diagram.md](block-diagram.md) | Power and signal flow, with the isolation barrier |
| [box-wiring.md](box-wiring.md) | Cords, glands, earth bond and nylon hardware in the box |
| [pinout.md](pinout.md) | Every connector, jumper, test point and used DevKit pin |
| [gpio-map.md](gpio-map.md) | ESP32-S3 GPIO to net to firmware, plus the pins to avoid |
| [temp-probe.md](temp-probe.md) | PT100 (MAX31865) & DS18B20 probe wiring, jack pinout, and hot-swap reference ([visual diagram](wiring/temp-probes-v1.png)) |
| [parts.md](parts.md) | BOM by who fits each part: JLCPCB, hand-solder, off-board |
| [prototyping.md](prototyping.md) | The breadboard setups used before the carrier |
| [verification.md](verification.md) | What has been checked against drawings or measured, and what hasn't |

## Keeping these in sync

The KiCad files (`../brewdial-carrier.kicad_sch`, `../brewdial-carrier.kicad_pcb`) are the source of truth. These docs
are written by hand. **When the schematic or board changes, update the affected tables here in the same commit.**
That covers nets, pins, GPIOs, references, values, positions and fitted/not-fitted status. When a firmware pin map in
`boards/` changes, update [gpio-map.md](gpio-map.md) too.

To check the docs against the board, export a netlist to a folder outside the repo and compare:

```powershell
& "C:\Program Files\KiCad\10.0\bin\kicad-cli.exe" sch export netlist --format kicadxml -o $env:TEMP\carrier.xml brewdial-carrier.kicad_sch
```
