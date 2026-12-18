# BrewDial Carrier Board Rev 2 (KiCad 10)

Rev 2 carrier PCB for an **ESP32-S3-DevKitC-1 (N16R8)** inside the **Hammond 1554P2GY** (`100 × 100 mm`, 2-layer, 1 oz, JLCPCB lowest-price tier). Built from proven commercial/industrial patterns (KinCony KC868, Raspberry Pi, Arduino) to deliver a stiff `5.0 V` head rail without diode voltage drop, add single-cable USB-C power + serial debugging, support both DS18B20 and PT100 (`MAX31865`) temperature probes via off-the-shelf locking JST-PH cables, and add an onboard UL-listed mains power rocker switch.

> **Mains Voltage Hazard (120 VAC).** The left half of the board carries live 120 VAC mains behind a routed 6 mm isolation slot (`MAINS_LV_ISOLATION`). `SW1` disconnects `L_IN` upstream of both `F1` (`8 A`) and `F2` (`1 A`), but `J1` and `SW1` pin 1 remain live whenever the mains cord is plugged in. Always unplug `J1` before handling or probing the HV side.

---

## Key Upgrades Over Rev 1

- **Stiff `5.05 V` Active Power Architecture (Fixes Rev 1 Voltage Sag):**
  - `PS1` upgraded to **Hi-Link `HLK-5M12`** (12 V isolated PSU) driving **12 V `G2RL-1A-E-DC12`** relays (`K1`, `K2`) directly (halves relay coil current) and feeding **`U3` (`TPS562200` / `TPS562201`)** 2 A synchronous buck (`12 V → 5.05 V`).
  - **`U4` (`TPS2116DRL`)** priority ideal-diode power-MUX (`35 mΩ`, `< 1 µA` reverse-current blocking) automatically selects Mains (`+5V_BUCK`) over Carrier USB-C (`+5V_USB`).
  - **`U5` (`AP22804AW5`)** `50 mΩ` solid-state eFuse with active `50 mV` reverse-voltage blocking + `C5` (`47 µF`) bulk cap feeds `J2` (`HEAD`).
  - Eliminates Rev 1's `SS34` Schottkys (`D1–D3`), `500 mA` PTC (`F3`), and manual jumpers (`JP1–JP3`). Worst-case loaded rail at `J2-1` stays **`≥ 4.91 V`** at `450 mA` on mains (vs `4.30 V` on Rev 1).
- **Onboard Mains Power Rocker (`SW1`):**
  - **E-Switch `R1966` Series** (`R1966ABLKBLKEP`, SPST, **15 A @ 125 VAC / 10 A @ 250 VAC UL/cUL**, straight PC pins, `7.0 mm` pitch) mounted in the HV pocket between `J7`/`J8` and `K1`/`K2`.
  - Breaks `L_IN` upstream of both `F1` (`8 A`) and `F2` (`1 A`), so flipping `SW1` OFF de-energizes both fuses, both relays, and `PS1`.
  - *Note:* Verify footprint against a 1:1 print with the physical `R1966` switch before soldering.
- **Single-Cable USB-C Power + Serial/JTAG Debugging (`J10`):**
  - **GCT `USB4105`** USB-C receptacle wired directly to ESP32-S3 native USB (`GPIO19`/`GPIO20`) via `22 Ω` series resistors (`R20`/`R21`) and `5.1 kΩ` CC pull-downs (`R18`/`R19`).
  - Powers the carrier + AMOLED on the bench over a single cable while enabling flashing and serial console — and is **100% safe to leave plugged in while Mains is ON** (`U4` `TPS2116` blocks reverse current into the PC).
- **Off-the-Shelf Locking Connectors (Zero Crimping):**
  - `J2` **HEAD (`JST-PH 1×4`):** `5V / GND / TX (GPIO17) / RX (GPIO18)`
  - `J4` **DS18B20 (`JST-PH 1×3`):** `3V3 / DATA (GPIO5, onboard 4.7k R8) / GND`
  - `J5` **RTD / MAX31865 (`JST-PH 1×6`):** `3V3 / GND / CLK (GPIO12) / SDO-MISO (GPIO13) / SDI-MOSI (GPIO11) / CS (GPIO10)` (ESP32-S3 native SPI2, matches MAX31865 header order 1-to-1)
  - `J6` **QWIIC (`JST-SH 1×4`):** `GND / 3V3 / SDA (GPIO8) / SCL (GPIO9)` (onboard 4.7k `R12`/`R13`)
  - `J3` **AUX (`2.54 mm 1×6`):** `5V / 3V3 / GND / GND / CH3 (GPIO15) / CH4 (GPIO16)`

---

## Known Issues & Power Safety Matrix

### Known Issue: Waveshare AMOLED `H1` USB-C Direct VBUS Tie (External Board Limitation)
On the **Waveshare `ESP32-S3-Touch-AMOLED-1.75`** display board (verified from Waveshare's official `ESP32-S3-Touch-AMOLED-1.75.pdf` schematic, net `NLVBUS`), Waveshare wired USB-C `VBUS` (`H1` pins `A4/B9`, `A9/B4`) **directly in bare copper** to the 8-pin header `VBUS` pin (`H2-1`) with **no series blocking diode or MOSFET**.

- **Impact:** If the Carrier is powered ON (Mains or Carrier `J10` USB-C, outputting `~5.05 V` on `J2-1`), `J2` is plugged into the AMOLED, **and** a standard laptop USB-C cable is *simultaneously* plugged into the **Waveshare AMOLED's own USB-C port (`H1`)**:
  - When `V_laptop > 5.10 V`, `U5` (`AP22804AW5`) blocks reverse current into the Carrier automatically.
  - When `V_laptop < 5.05 V` (e.g., `4.90 V` laptop port or sleeping `0 V` port), current flows in the forward direction (`Carrier → J2 → Waveshare VBUS → Laptop USB`), which is electrically indistinguishable from normal AMOLED load current at the Carrier's pins.
- **Workarounds (Zero Firmware Required):**
  1. **Unplug `J2`** (single click-in 4-pin JST-PH plug) before connecting USB-C directly to the Waveshare AMOLED, **or**
  2. Use a **USB Power Blocker / data-only cable** (e.g., PortaPow / Power Blough-R, or Kapton tape on USB-A pin 1 `+5V`) when flashing the AMOLED while connected to a live carrier, **or**
  3. Flash the AMOLED over **Wi-Fi OTA**.

### Power Combination Safety Matrix

| Mains (`J1`, `SW1` ON) | Carrier USB-C (`J10`) | DevKit USB-C (`U1`) | AMOLED USB-C (`H1`) | Status | Hardware Mechanism |
| --- | --- | --- | --- | --- | --- |
| ON | OFF | OFF | OFF | **SAFE** | Normal operation (`HLK-5M12 → TPS562200 → TPS2116 → AP22804`) |
| OFF | ON | OFF | OFF | **SAFE** | Single-cable bench power + serial/flash (`TPS2116` selects `J10`) |
| ON | ON | OFF | OFF | **SAFE** | `TPS2116` prioritizes Mains & blocks backfeed to laptop (`< 1 µA`); USB data works |
| ON or OFF | OFF | ON | OFF | **SAFE** | DevKitC-1 has onboard `1N5819` Schottky diodes (`D1`/`D7`); `TPS2116` blocks reverse |
| OFF | OFF | OFF | ON | **SAFE** | `U5` (`AP22804AW5`) blocks reverse current from AMOLED into Carrier |
| **ON** *(or `J10` ON)* | *any* | *any* | **ON (w/ `J2` plugged)** | **UNSAFE** | Waveshare `H1` lacks a USB blocking diode (see Known Issue above — unplug `J2` or use USB power blocker) |

---

## Verification & Fabrication Export

Run the full read-only verification gate (datasheet footprints, locked mains copper, isolation rules, antenna keepout, JLCPCB edge clearances, loaded `J2` voltage math, KiCad ERC, and KiCad DRC with `--schematic-parity`):

```powershell
& "C:\Program Files\KiCad\10.0\bin\python.exe" scripts\verify.py
```

Generate JLCPCB SMT BOM + CPL (SMD parts only; THT parts `J1/J2/J3/J4/J5/J7/J8`, `F1/F2`, `K1/K2`, `PS1`, `RV1`, `SW1`, `U1` sockets are hand-soldered):

```powershell
& "C:\Program Files\KiCad\10.0\bin\python.exe" scripts\jlc_assembly.py brewdial-carrier-v2.kicad_pcb
```
