# Verification status

> **Rule (Ricky):** before any fab release, check every module and connector footprint against the maker's
> dimension drawing. Where Ricky has the part, he measures the critical spacings too. Record each result here, with
> its source.

`../scripts/verify.py` checks several footprints against datasheet numbers written in the script. That proves the
footprint matches the script, and only matches the part if the script's numbers came from the right drawing. The
Source column below says where each number came from.

## Verified

| Item | What was checked | Source |
| --- | --- | --- |
| U1 DevKitC-1 socket | Rows 25.4 mm (1.0") apart, 2.54 mm pitch, 22 pins per row | Ricky measured a real ESP32-S3-DevKitC-1, and it agrees with Espressif's dimension drawing. Espressif's KiCad footprint says 22.86 mm, which is **wrong**. The first v1 order used it and was cancelled |
| K1/K2 Omron G2RL-1A-E | Six 1.3 mm holes in rows 7.5 mm apart. Coil pins at 0, contact pin 13 at 20 mm, contact pin 14 at 25 mm | Omron G2RL drawing (README checks, 2026-12-07). verify.py checks the pads against these numbers |
| PS1 HLK-5M05 | AC pins 6.0 mm apart. Outputs 18 mm apart and 33.6 mm from the AC pins | Hi-Link drawing. verify.py |
| F1/F2 Schurter 0031.8201 | 1.3 mm holes 22.5 mm apart, 2.7 mm centre peg hole | Schurter OGN drilling diagram. verify.py |
| J1/J7/J8 pads | 7.5 mm pitch, 0.9 mm square pins (1.4 mm drill fitted) | **Phoenix 1731035** datasheet: the part bought for v1. Its body is still open, see below |
| Board outline | 100 x 100 mm, 2 layers, edge clearances | verify.py against JLCPCB's limits |
| Mains copper and isolation | Track widths, locked tracks, 6 / 3 / 1 / 2.9 / 0.5 mm rules, isolation strip, antenna keep-out | verify.py and KiCad DRC |
| Box and panel numbers | 1554P inside sizes, insert pattern 98 x 56, 1554NPL panel 107.70 x 106.68 with corner notches | Hammond 1554P drawing REV 01.04.2026. From the drawing, **not measured** |

## Not verified

| Item | What is open |
| --- | --- |
| J1/J7/J8 body | The part is the Phoenix 1731035, but the footprint's body outline, silkscreen, courtyard and 3D placeholder still come from the **Metz Connect RT02703HBLC**. Check the Phoenix body against its drawing, including that the J7 and J8 bodies fit side by side, and check its wire-entry height for the gland z. Mount each block with its wire entry facing the board edge, beside the L/N/PE labels |
| J1/J7/J8 height | The 15.0 mm body height in the 3D placeholder is **assumed**: it came from the Metz part, whose drawing couldn't be read. The Phoenix height isn't checked |
| K1/K2 body | Footprint holes checked (above), but the body height (15.7 mm) came from Omron's datasheet **via search results**, not the drawing itself. Ricky hasn't measured a part |
| U1 DevKit length and height | Length past the last pins at each end isn't measured: the antenna end must sit over the keep-out, and the USB end must clear the corner column at board y 95.5. The 15.8 mm stack height is **assumed** |
| Box corner columns | The column envelope (and the board's corner notches) came from the panel's notches. Measure the real 1554P columns at standoff height |
| Panel thickness and standoffs | 1.2 mm panel and 10 mm standoffs are **assumed**. Gland z positions depend on them and on the terminal's wire-entry height |
| Gland positions | All wall positions are planned from the drawing, not test-fitted |
| 3D models | K1/K2, J1/J7/J8 and U1 use **placeholder boxes** (`../lib/3d/`), not vendor models. Only PS1 uses KiCad's model |
| U2 MCP23008 INT | No pull-up on the board. Firmware must enable GPIO12's internal pull-up, or set INT to push-pull |
## Found on the v1 board

| Item | What was found | Fix |
| --- | --- | --- |
| Head 5 V too low for the AMOLED 1.75 | On 2026-12-15, Ricky ran the board from the DevKit's USB with JP3 closed. He measured about 4.2 V at the AMOLED header with the display connected, and the display stayed dark. The same display boots on its own USB-C. Waveshare's schematic wires header pin 1 straight to USB VBUS and the AXP2101 VBUS input. The AXP2101's default input-voltage limit is about 4.36 V (taken from the XPowers driver, not read in the datasheet), so at 4.2 V it draws almost nothing. Two Schottky drops (D1 or the DevKit's diode, then D3, SS34) plus F3 leave too little. On mains it is expected to read about 4.3 V | Bench: power the head from its own USB, with only GND/TX/RX on J2. Rework: bridge D3. `verify.py --bridge=D3` gives about 4.5 V typical, 4.05 V worst case, so measure it. For the box on mains, also bridge D1 (`--bridge=D1,D3`: 4.5 V worst case), and stop bench-powering over USB once D1 is bridged. With D3 bridged, the head's USB can back-feed the carrier, so don't plug it in while the head is on J2. v2: replace D1/D3 with an ideal diode or load switch so the head sees at least 4.75 V |
