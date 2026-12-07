# Parts

From the schematic's values and footprints. The LCSC numbers aren't in the schematic fields. They live in
`../scripts/jlc_assembly.py`, which writes JLCPCB's BOM and CPL. No prices here.

## JLCPCB assembles (SMD, top side)

27 parts. These are the parts `jlc_assembly.py` places.

| Refs | Qty | Value | Footprint |
| --- | --- | --- | --- |
| C1 | 1 | 100 nF | 0805 |
| D1, D2, D3 | 3 | SS34 Schottky | SMA |
| D4, D5 | 2 | 1N4148W (relay flyback) | SOD-123 |
| F3 | 1 | 500 mA hold PTC (head supply) | 1206 |
| J6 | 1 | JST SM04B-SRSS-TB, Qwiic | JST SH 4-pin, right angle |
| LED1 | 1 | green (5V) | 0805 |
| LED2 | 1 | red (HEAT) | 0805 |
| LED3 | 1 | blue (COOL) | 0805 |
| Q1, Q2 | 2 | AO3400A N-MOSFET | SOT-23 |
| R1, R4, R7 | 3 | 1k | 0805 |
| R2, R5 | 2 | 100R | 0805 |
| R3, R6, R10, R11, R14 | 5 | 10k | 0805 |
| R8, R9, R12, R13 | 4 | 4.7k | 0805 |

### Not fitted on v1 (DNP)

| Ref | Value | Footprint | Notes |
| --- | --- | --- | --- |
| U2 | MCP23008-E/SO, I2C address 0x20 | SOIC-18W | Optional I/O expander for J9. It was out of stock at JLCPCB in 2026-12, so `jlc_assembly.py` leaves it out. The pads are there for hand-soldering. Flagged DNP in the schematic and PCB |

## Hand-solder (through-hole)

| Refs | Qty | Part | Footprint / notes |
| --- | --- | --- | --- |
| K1, K2 | 2 | Omron G2RL-1A-E-DC5 relay (5 V coil, 1 Form A, 16 A) | `BrewDial:Relay_SPST_Omron_G2RL-1A-E_Slot` |
| PS1 | 1 | Hi-Link HLK-5M05 (5 V, 5 W) | `BrewDial:Converter_ACDC_Hi-Link_HLK-5Mxx_Slot` |
| J1, J7, J8 | 3 | Phoenix 1731035 (MKDS 3/3-7.5), 3-pole screw terminal, 7.5 mm pitch | `BrewDial:TerminalBlock_MetzConnect_RT02703HBLC_Pad3.5mm`. The pads match the Phoenix part; the body outline and silkscreen are the Metz part's. Wire entry faces the board edge, beside the L/N/PE labels |
| F1, F2 | 2 | Schurter 0031.8201 5x20 fuse holder | KiCad `Fuseholder_Cylinder-5x20mm_Schurter_0031_8201_Horizontal_Open` |
| RV1 | 1 | 10D271K varistor, 275 VAC, 12 mm disc (optional) | 7.5 mm pitch |
| U1 | 2 | 1x22 female header, 2.54 mm (DevKit sockets) | Rows 25.4 mm apart |
| J2 | 1 | 1x8 pin header, 2.54 mm | vertical |
| J3, J4, J5 | 3 | 1x6 pin header, 2.54 mm | vertical |
| J9 | 1 | 1x4 pin header, 2.54 mm | vertical (only useful with U2 fitted) |
| JP1, JP2, JP3 | 3 | 1x2 pin header, 2.54 mm | plus a shunt for each |
| TP14, TP15, TP16 | 3 | Keystone 5010-5014 test loop | GND |

TP1-TP13 are bare pads with nothing to fit. H1-H4 are plain holes.

## Off-board

| Item | Qty | Notes |
| --- | --- | --- |
| ESP32-S3-DevKitC-1-N16R8 | 1 | Plugs into U1 |
| Fuse 8 A T, 5x20 mm | 1 | F1, relay contacts |
| Fuse 1 A T, 5x20 mm | 1 | F2, PS1 |
| Jumper shunts, 2.54 mm | 3 | JP1-JP3 (JP3 normally parked on one pin) |
| Hammond 1554P2GY enclosure | 1 | |
| Hammond 1554NPL steel panel | 1 | Bonded to PE |
| M3 x 8 panel screws (Hammond 1591MM100) | 4 | Panel to the box inserts |
| Standoffs, 10 mm (assumed height) | 4 | **Nylon at H1 and H3** (required); nylon recommended at H2 and H4 |
| M3 nylon screws and washers | 4 sets | Low pan head (2 mm or less) at H4, under the DevKit |
| M16 x 1.5 nylon cord gland | 4 | 3 mains (J1, J7, J8), 1 head cable |
| M12 nylon cord gland | 2 | Probe cables |
| Mains plug cord, 16 AWG+, L/N/PE | 1 | To J1 |
| Cord with cord-end socket, 16 AWG+ | 2 | Heat (J7) and cool (J8) outlets |
| Ring terminal (M3) + green/yellow lead, 16 AWG+ | 1 | Panel earth bond |
| Lever connector (e.g. WAGO 221) | 1 | PE splice ahead of J1 |
| Head cable | 1 | J2 to the display: 5 V, GND, crossed TX/RX |
| Probe(s) | 1-2 | J4 / J5. The firmware reads a DS18B20 on J4 (close JP1) |
