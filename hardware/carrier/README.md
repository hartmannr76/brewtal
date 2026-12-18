# BrewDial carrier board (KiCad)

Carrier for an ESP32-S3-DevKitC-1 (N16R8) with two mains relays (heat / cool, 120 VAC, 8 A fused),
an HLK-5M05 supply, the head connector, two sensor ports, Qwiic and an optional MCP23008.
2 layers, 1.6 mm, 1 oz, **100 x 100 mm** (JLCPCB's lowest-price size), with a notch in each corner for the
enclosure's lid-screw columns. Made with **KiCad 10.0.7**. Enclosure: **Hammond 1554P2GY** + **1554NPL** steel panel.

Wiring diagrams, pinout, GPIO map, parts and verification status: [docs/README.md](docs/README.md).

> Mains voltage. The board has a routed isolation slot with a 6 mm copper keep-out between the
> mains zone (left) and the low-voltage zone (right); PS1, K1 and K2 straddle it. Review the
> open checks below before ordering, and never work on it with J1 powered.

## Files

| Path | What |
| --- | --- |
| `brewdial-carrier.kicad_pro/.kicad_sch/.kicad_pcb` | the project (open the `.kicad_pro`) |
| `brewdial-carrier.kicad_dru` | custom DRC rules: relay contact pin floor (2.9 mm), mains to LV 6 mm, mains to board edge/slot 3 mm, mains to unplated holes 1 mm, GND to unplated holes 0.5 mm, one thermal spoke enough on GND pins (they also have tracks). Rule areas in the PCB: antenna, isolation strip, and a circle with no tracks, vias or pour on either layer at each mounting hole |
| `lib/` | project symbols, DevKitC-1 socket footprint, project copies of KiCad footprints (K1/K2, PS1, J1/J7/J8), placeholder 3D models |
| `scripts/verify.py` | read-only checks to run before ordering (see Checking and exporting) |
| `scripts/export.ps1` | runs the checks, then writes everything in `exports/` |
| `scripts/jlc_assembly.py` | JLCPCB assembly BOM + CPL for the SMD parts |
| `scripts/dump_geometry.py` | prints outline, keep-outs and part positions, for enclosure planning |
| `exports/` | generated, not committed: schematic PDF, PCB PDF (one page per layer), 1:1 fit-test PDF, 3D renders, ERC/DRC reports, BOM, `verify.txt`, `geometry.txt` |
| `exports/fab/` | generated, not committed: Gerbers + Excellon drill, `brewdial-carrier-jlcpcb.zip`, `jlc-bom.csv`, `jlc-cpl.csv` |

## Editing

The KiCad files are the source. Edit the schematic and board in KiCad; nothing here rewrites them.
The first version was laid out by scripts (placement, mains copper, a grid router, silkscreen
placement); they are not part of the project any more. The mains tracks are locked so they don't
move by accident; unlock one in KiCad to change it.

## Checking and exporting

Before ordering, from this folder:

```powershell
pwsh scripts\export.ps1
```

It stops if a check fails. Otherwise it writes the PDFs, BOM, renders, Gerbers, drill files, the JLCPCB
zip, and the JLCPCB assembly BOM and CPL into `exports/`. To run only the checks:

```powershell
& "C:\Program Files\KiCad\10.0\bin\python.exe" scripts\verify.py
```

`scripts/verify.py` only reads the files. It runs:

- KiCad ERC, and DRC with schematic parity: no violations, nothing unconnected.
- Footprints against the datasheets of the parts we bought, relative to each part so moving parts is fine:
  DevKit rows 25.4 mm apart (Espressif's footprint says 22.86, which is wrong), G2RL relay holes,
  HLK-5M05 pins, Schurter fuse holder pins and peg hole, Phoenix terminal block pitch and drills.
- Mains copper: each mains net no narrower than designed (4.0 mm trunk; HEAT_H/COOL_H 1.9, N and L_PSU 1.0),
  all tracks locked, no vias or zones; the isolation rules in `brewdial-carrier.kicad_dru` still at
  6 / 3 / 1 / 2.9 / 0.5 mm; every mains net in the MAINS class; the isolation strip keep-out in place.
- The antenna keep-out still covers the DevKit's module end (module plus 3 mm), wherever U1 sits.
- JLCPCB: outline within 100 x 100 mm, 2 layers, holes at least 0.5 mm and pad copper 0.3 mm from the edge.
- Head supply: follows the nets from each 5 V source (PS1, and the DevKit's USB with JP3 closed) to J2 pin 1, adds
  the diode and PTC drops at each display's current, and fails if the worst case is below what that display needs
  (`HEADS` in the script). `--bridge=D3` (or `--bridge=D1,D3`) shows the result of a rework that bridges those parts.

If you swap a part on purpose (another relay, another terminal block), update its entry at the top of
`verify.py` from that part's datasheet. The checks don't replace a look at the 1:1 fit-test PDF with the
real parts when a footprint is new.

### 3D models

K1/K2 and PS1 use project copies of KiCad's footprints (`lib/BrewDial.pretty/*_Slot`, made by
made with the first layout): same pads, with the silkscreen cut at the slot. J1/J7/J8 use a copy with
3.5 mm round pads. KiCad ships no model for K1/K2, J1/J7/J8 and the DevKit. The renders use **placeholders**
(plain boxes) in `lib/3d/`; none of them is a vendor file.

| Model | Plan outline | Height above the board |
| --- | --- | --- |
| K1/K2 G2RL-1A-E | KiCad footprint | 15.7 mm max (Omron datasheet, via search results) |
| J1/J7/J8 RT02703HBLC | KiCad footprint | 15.0 mm, **assumed**: the datasheet drawing could not be read (pins 4.1 mm are from it) |
| U1 DevKitC-1 in sockets | BrewDial footprint | 15.8 mm, **assumed**: 8.5 socket + 2.5 header + 1.6 board + 3.2 module; USB ports not drawn |
| PS1 HLK-5M05 | KiCad footprint and model | 18.1 mm |

Net classes: MAINS (L_IN, N, PE, L_RELAY, L_PSU, HEAT_H, COOL_H) 3 mm clearance, 4.0 mm tracks (L_PSU 1.0 mm);
PWR (+5V, +5V_PS, DEVKIT_5V, 5V_HEAD_D, +5V_HEAD, K1_COIL, K2_COIL) 0.6 mm, 0.7 mm vias;
Default (signals, +3V3, GND) 0.25 mm / 0.2 mm. GND is poured on both layers, LV zone only, stitched.
0.6 mm (1 oz) carries the board's 5 V currents (under 1 A) with a small temperature rise.

Mains copper is plain locked tracks, no vias (`scripts/verify.py` checks the widths):

- Top: L_IN, L_RELAY, HEAT_H, COOL_H and PE.
- Bottom: N, and L_PSU (1.0 mm, carries only the HLK-5M05's current).
- HEAT_H and COOL_H narrow to 1.9 mm for the last few mm into each relay contact pin (K1/K2 pins 13 and 14). Those pins are 5 mm apart, so 4.0 mm tracks could not keep 3 mm.
- N narrows to 1.0 mm on its branches to PS1 and RV1, which carry little current.

DRC enforces 3 mm between mains nets (2.9 mm between the relay's own contact pads), 6 mm from mains to LV,
and 3 mm from mains to the board edge, the notches and the slot.

Mains terminals J1/J7/J8 are **Metz Connect RT02703HBLC** (3-pole, 7.5 mm pitch). The footprint is KiCad's, copied to
`BrewDial:TerminalBlock_MetzConnect_RT02703HBLC_Pad3.5mm` with 3.5 mm round pads, 1.4 mm drill and pads 4.0 mm apart.
The pins are in a column at layout x 13: J7 (heat) at y 11 / 18.5 / 26, J8 (cool) at 35 / 42.5 / 50, and J1 (mains in) at 59 / 66.5 / 74.
The wire entries face the left edge.

### Silkscreen

Every label (1.0 mm high, 0.15 mm line) is placed outside every courtyard, clear of pads, vias, holes,
slot, notches and the edge. Each label sits on the same side of the slot as its part, and never closer to another part
than to its own. What is printed:
- References of the parts you solder: J1-J9, JP1-JP3, K1/K2, PS1, F1/F2, RV1, U1. The stacked header rows J3/J4/J5 have their
  label in the gap below the row (J3/J4 in 0.8 mm text).
- Mains pin names beside J1/J7/J8, "MAINS OFF" beside JP3, the warning text, and every test-point label.
- The LEDs' function, to the right of each: HEAT (LED2), COOL (LED3), 5V (LED1), in 0.8 mm text.
- Header pin-outs on the back silkscreen, under the mains zone.

The SMD parts JLCPCB places (R, C, D, Q, F3, U2) have their reference on Fab only (the PCB PDF's Fab page and the CPL
show them). Values are on Fab only. Header pin 1 is the square pad. The diodes and LEDs keep their footprints' cathode
marks.

### Test points (low-voltage side only)

Layout mm; the board's top-left corner is (0, 0), +y is down. These are bare 1.5 mm pads on the top side,
except the GND points, which are loops (Keystone 5010-5014).

| Ref | Net | Label | x, y |
| --- | --- | --- | --- |
| TP1 | +5V_PS (HLK output, before D1) | PSU | 60, 93.5 |
| TP2 | +5V | 5V | 63.5, 93.5 |
| TP3 | DEVKIT_5V | DEV | 69.8, 88 |
| TP4 | +5V_HEAD (after F3) | HEAD | 60, 88 |
| TP5 | +3V3 | 3V3 | 67, 93.5 |
| TP6 / TP7 | Q1_G / Q2_G (after the gate resistor) | Q1_G / Q2_G | 80, 13 / 83.5, 13 |
| TP8 / TP9 | K1_COIL / K2_COIL (drains) | K1_COIL / K2_COIL | 80, 16.8 / 83.5, 16.8 |
| TP10 / TP11 | SDA / SCL | SDA / SCL | 92.5, 13 / 96, 13 |
| TP12 / TP13 | EXP_INT / EXP_RST | INT / RST | 63.5, 88 / 67, 88 |
| TP14 / TP15 / TP16 | GND loop: relay drivers / supply / headers | GND | 88.5, 15 / 55.5, 94.5 / 55.5, 88.5 |

All test points are on the LV side, right of the slot. Keep probes there.

## Board outline and holes

- Outline: 100 x 100 mm, with a rectangular notch at each corner. The notches are 16.9 mm along x, and
  6.0 mm deep at the top and 4.5 mm deep at the bottom (cut lines at y = 6.0 and y = 95.5). They clear the box's lid-screw columns (next section).
  JLCPCB's router leaves a small radius in the inside corners. That's fine.
- Slot: 2 mm wide at x 48.5-50.5, from y 3 to y 97 (closed 3 mm from the top and bottom edges).
- Mounting holes: 3.2 mm, unplated. Each has a no-copper circle on both layers:

  | Hole | x, y | Keep-out diameter | Side |
  | --- | --- | --- | --- |
  | H1 | 30, 4 | 9 mm | mains |
  | H2 | 96, 22 | 9 mm | LV, next to the antenna keep-out |
  | H3 | 30, 96.5 | 9 mm | mains |
  | H4 | 86.4, 84 | 7 mm | LV, under the DevKit, between its socket rows |

  The screw at H4 sits under the DevKit. Use a low pan head (2 mm or less): the DevKit's underside is about 11 mm up.
- Antenna: no copper on either layer under the DevKit's module antenna, 3 mm past it on each side and 5 mm past
  its tip (rule area ANTENNA_KEEPOUT, x 73.8-97.8, y 24.0-39.9, narrowed between the socket rows).

## Enclosure: Hammond 1554P2GY + 1554NPL steel panel

Dimensions are from Hammond's 1554P drawing (REV 01.04.2026): outside 120 x 120 x 80, inside 111.89 (length) x
108.39 (width) at the floor, inside height 74 (65 base + lid). There are four M3 brass inserts on 6.0 mm bosses
on a 98 (length) x 56 (width) pattern, and the M4 lid screws are in full-height columns in the corners.
The 1554NPL panel is 107.70 x 106.68 with notched corners: 8.34 mm along the length and 19.22 mm along the width.

**Box coordinates:** origin at the box centre. L runs along the length (towards the end walls); W runs across
the width (towards the long walls).

- Board x is W + 50, so the mains edge of the board faces the long wall at W = -54.2, 4.2 mm away.
- Board y is L + 50.75. The board sits 0.75 mm off centre, towards the end wall that board y = 0 faces: 5.2 mm from that wall and 6.7 mm from the other.

**Why the notches:** I took the column envelope from the panel's corner notches. In board coordinates it is
x < 15.9 or x > 84.1 together with y < 5.25 or y > 96.25. The board notches add 0.75-1 mm of clearance.
Measure a real box before ordering: a column larger than the panel notch would hit the board.

**Stack-up (z above the inside floor):**

| Layer | z (mm) |
| --- | --- |
| Insert bosses | 6.0 |
| Panel top (1.2 mm panel thickness **assumed**) | 7.2 |
| Board bottom (10 mm standoffs) | 17.2 |
| Board top | 18.8 |
| PS1 top | 36.9 |
| K1/K2 top | 34.5 |
| DevKit top | 34.6 |
| Base rim | 65 |
| Lid inside | 74 |

**Panel:**

- Screw the panel to the four inserts with the M3 x 8 screws Hammond lists (1591MM100). In board coordinates those
  screws sit at x 22 / 78, y 1.75 / 99.75, under the board's edges, about 8 mm below its bottom face.
- Drill the panel for the four board standoffs at the H1-H4 positions. In box coordinates (W, L) they are:
  H1 (-20, -46.75), H2 (+46, -28.75), H3 (-20, +45.75), H4 (+36.4, +33.25). Each is at least 8 mm from an insert screw.
- **Bond the steel panel to PE.** Put a ring terminal under one insert screw and run a green/yellow lead, 16 AWG or heavier,
  to the incoming PE. Splice it before J1 with a lever connector (e.g. WAGO 221) rather than two wires in J1's clamp,
  unless the terminal's datasheet allows two wires.

**Grounded metal and mains:** the panel and its screws are grounded metal, so mains copper needs basic-insulation
spacing to them.

- Use **nylon standoffs, nylon screws and nylon washers at H1 and H3** (mains side). H1's hole edge is 3.4 mm from the HEAT_H track (5 mm from its centre).
  A metal standoff there would leave less than 3 mm to grounded metal.
- Nylon is also recommended at H2 and H4: H2 is next to the antenna, and H4 is under the DevKit.
- Through-hole leads stick out about 2.5 mm under the board, so the lowest mains lead is about 7.5 mm above the panel.
  The panel screws' heads (about 2 mm) are at the board's edges, at least 5 mm from any mains lead.
- The isolation slot has no metal under it except the panel, 10 mm below. A barrier fin, if you add one, must be plastic.

**Cutouts** (rough; fix them against the real parts):

- **Mains long wall (W = -54.2):** three M16 x 1.5 nylon cord glands in one row, hole 16.0-16.3 mm, z 25, one in line with the middle pin of each terminal.
  Turn each nut's flats to face its neighbours. The J7 nut then clears the corner column by about 1 mm.

  | Gland | L | Cord | Terminal |
  | --- | --- | --- | --- |
  | 1 | -31.5 | heat outlet (cord-end socket) | J7 |
  | 2 | -7.5 | cool outlet (cord-end socket) | J8 |
  | 3 | +16.5 | mains plug cord | J1 |

  The front of each terminal is about 11 mm inside the wall. Each cord comes straight in through its gland and the jacket ends just inside,
  where the three conductors fan out 7.5 mm to their pins. Each gland must clamp the jacket, not the conductors.
- **LV long wall (W = +54.2):** head cable M16 at L +12, probe cables M12 at L -6 and L -22, all at z 50 so the nuts clear the
  DevKit (its top is at z 34.6). Wires then drop to J2-J9 at the board's lower middle.
- **No USB cutout.** The DevKit's USB ports face the far end wall, behind a corner column. For USB work, unplug the DevKit and take it out of the box.
- **Cords:** 16 AWG or heavier, L/N/PE. Leave PE the longest conductor in each cord. Check wires with a meter, not by colour alone.
  There is no inlet fuse: the plug cord is protected only by the house breaker. F1 (8 A) protects J7/J8, and F2 (1 A) protects PS1.

## Ordering from JLCPCB (board + SMD assembly)

- **PCB:** upload `exports/fab/brewdial-carrier-jlcpcb.zip` with these settings:
  - 2 layers, 1.6 mm, 1 oz copper;
  - lead-free HASL (JLCPCB's default OSP finish rules out Economic assembly);
  - 100 x 100 mm (the zip's outline already has the corner notches and the slot).
- **Assembly:** Economic, top side, 2 boards. Upload `exports/fab/jlc-bom.csv` and `exports/fab/jlc-cpl.csv`, made by
  `scripts/jlc_assembly.py`. They cover 27 SMD parts:
  - C1, D1-D5, F3, J6, LED1-3, Q1/Q2, R1-R14.
  - U2 (MCP23008, optional) is left out: it was out of stock at JLCPCB in 2026-12. Its pads are there to
    hand-solder later; add its LCSC number back in `jlc_assembly.py` to have it placed.
  - Extended (non-basic) parts carry a setup fee each: F3 and J6, plus LED3 if JLCPCB lists it as extended.
- **Check the placement preview** before paying. JLCPCB's models are sometimes turned against KiCad's, especially for
  SOT-23 (Q1/Q2), SOIC (U2) and the JST connector (J6). Check the polarity of D1-D5 (cathode bar) and LED1-3.
  Fix any rotation in the preview.
- **Hand-solder** the through-hole parts (`exports/brewdial-carrier-bom.csv` lists them all):
  - power and mains: K1/K2, PS1, J1/J7/J8, F1/F2 holders, RV1;
  - headers and jumpers: J2-J5, J9, JP1-JP3, and the DevKit sockets on U1;
  - TP14-TP16 GND loops.

  The other test points are bare pads.

## Checks

Done before the v1 order (2026-12-07):
- **Footprints against datasheets:** K1/K2 (Omron G2RL drawing: six 1.3 mm holes, rows 7.5 mm apart, coil
  pins 1/8 at 0, contact pins 3/6 at 20 mm = pad 13 and 4/5 at 25 mm = pad 14), PS1 (Hi-Link drawing: AC
  pins 6.0 mm apart, outputs 18 mm apart and 33.6 mm from the AC pins), F1/F2 (Schurter OGN drilling
  diagram: 1.3 mm holes at 22.5 mm, 2.7 mm centre hole), J1/J7/J8 pads (Phoenix 1731035: 7.5 mm pitch,
  0.9 mm square pins).
- **DevKit row spacing:** 25.4 mm (1.0"), measured on a real ESP32-S3-DevKitC-1. Espressif's KiCad footprint
  has 22.86 mm, which is wrong; the first v1 order used it and was cancelled.

Still open (check before final assembly in the box):
1. **Corner columns.** Measure the 1554P's lid-screw columns at standoff height against the notch envelope above.
2. **DevKit length** past the last pins at each end: the antenna end must stay over the keep-out, and the USB
   end must clear the corner column at board y 95.5.
3. **Terminal blocks.** The J1/J7/J8 silkscreen and courtyard are the Metz RT02703HBLC's; the Phoenix 1731035
   body may differ. Mount each with its wire entry facing the board edge (beside the L/N/PE labels).
4. **MCP23008 INT pull-up** (if U2 is fitted). None on the board: enable the ESP32's internal pull-up on GPIO12
   or configure INT as push-pull.
5. **JP3** bypasses D2 for USB bring-up: close it only with mains unplugged (better: with the DevKit out of the box).
6. **Panel thickness and standoffs.** The 1.2 mm panel and 10 mm standoffs are assumptions. Everything still fits
   with 8-12 mm standoffs. Check the gland z against the real terminal's wire entry height.
7. **Antenna.** The keep-out covers the module antenna plus 3 mm each side (5 mm past its tip) on both layers, but
   H2's nylon screw and the sensor cables sit near it.
8. **Barrier fin.** PS1, K1 and K2 sit directly over the slot, so a fin from below can only rise through it
   between them and below PS1 (y 62.5-97).
