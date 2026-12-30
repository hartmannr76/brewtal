# BrewDial Carrier LV Board (`50 × 100 mm`, KiCad 10)

Low-voltage control, power-management, and I/O half of the split BrewDial carrier architecture. Houses the **ESP32-S3-DevKitC-1 (N16R8)**, active `12 V → 5.05 V` power supply + ideal-diode USB-C power MUX, head eFuse, single-cable USB-C serial/power, and locking JST-PH/SH/XH connectors — with **zero 120 VAC mains copper on the board**.

Designed to sit on the right half (`X = 150..200 mm`) of the **Hammond 1554P2GY / 1554NPL** steel panel alongside a separate `~46 × 100 mm` HV Mains & Relay board across a `4 mm` physical air gap, linked by a single 4-pin locking **JST-XH (`J1`)** low-voltage cable.

---

## Connector Pinout

| Ref | Type | Function | Pinout (Pin 1 = square pad) |
| --- | --- | --- | --- |
| **`J1`** | **JST-XH 1×4** (`2.50 mm`) | **HV Link** *(to future HV board or 12 V bench supply)* | `1: +12V`, `2: GND`, `3: HEAT_EN (GPIO6)`, `4: COOL_EN (GPIO7)` |
| **`J2`** | **JST-PH 1×4** (`2.00 mm`) | **Display Head** *(Waveshare AMOLED, `C5` 47 µF beside)* | `1: +5V_HEAD`, `2: GND`, `3: TX (GPIO17)`, `4: RX (GPIO18)` |
| **`J3`** | **Pin Header 2×6** (`2.54 mm`) | **Expanded AUX / Bench I/O** *(9 spare safe GPIOs)* | Odd: `1: +5V`, `3: GND`, `5: G15 (CH3)`, `7: G1 (ADC1)`, `9: G38`, `11: G47` · Even: `2: +3V3`, `4: G14`, `6: G16 (CH4)`, `8: G2 (ADC1)`, `10: G39`, `12: G21` |
| **`J5`** | **JST-PH 1×6** (`2.00 mm`) | **Unified Probe 1** *(SPI2 / 1-Wire / ADC1, onboard 4.7 kΩ `R8` on Pin 6)* | `1: +3V3`, `2: GND`, `3: CLK (GPIO12)`, `4: SDO (GPIO13)`, `5: SDI (GPIO11)`, `6: CS/1-Wire/ADC1 (GPIO10)` |
| **`J6`** | **JST-PH 1×6** (`2.00 mm`) | **Unified Probe 2** *(SPI3 / I2C / 1-Wire / ADC1, onboard 4.7 kΩ `R12/R13` on 3–4 + `R9` on Pin 6)* | `1: +3V3`, `2: GND`, `3: CLK/SCL (GPIO9)`, `4: SDO/SDA (GPIO8)`, `5: SDI (GPIO5)`, `6: CS/1-Wire/ADC1 (GPIO4)` |
| **`J10`** | **USB-C 16P** (`GCT USB4105`) | **Bench 5 V Power + ESP32-S3 Native USB** | `D+/D-` → `GPIO20/19` via `22 Ω` (`R20/R21`); `5.1 kΩ` CC (`R18/R19`) |

*Dual Unified Probe Ports (`J5` & `J6`):* Both `PROBE 1 (J5)` and `PROBE 2 (J6)` use the exact same 6-pin JST-PH (`2.00 mm`) pinout matching the MAX31865 breakout header 1-to-1 (`3V3, GND, CLK, SDO, SDI, CS`). Onboard `4.7 kΩ` pull-ups (`R8` on `J5-6` / `GPIO10`, `R9` on `J6-6` / `GPIO4`) handle MAX31865 `CS`, DS18B20 1-Wire, and NTC thermistor `ADC1` dividers with zero jumpers — and `J6` pins 3–4 (`GPIO9/8`) keep `4.7 kΩ` `R12/R13` pull-ups so any I2C sensor also works on `PROBE 2` simultaneously with an SPI probe on `PROBE 1`.

*Keying safety:* `J1` (`HV_LINK`, `12 V`) uses **2.50 mm JST-XH** while `J2` (`HEAD`, `5 V`) uses **2.00 mm JST-PH**, making it physically impossible to plug the 5 V display into the 12 V HV link.

### Onboard Status LEDs (all JLCPCB Basic 0805)
- **`LED1` (Green, `5V`):** `+5V` main rail indicator (`R1` 1 kΩ).
- **`LED2` (Red, `H`):** `/HEAT_EN` (`GPIO6`, `R4` 1 kΩ → GND, ~1.5 mA) — works standalone on your desk with no HV board attached.
- **`LED3` (Yellow, `C`):** `/COOL_EN` (`GPIO7`, `R7` 1 kΩ → GND, ~1.3 mA) — works standalone on your desk with no HV board attached.

### Future HV Board Interface Contract (`J1`)
The separate HV Mains & Relay board houses `J1` (mains in), `SW1` (15 A rocker), `F1` (8 A), `F2` (1 A), `RV1`, `PS1` (`HLK-5M12`), `K1`/`K2` (`G2RL-1A-E-DC12`), **plus the `Q1`/`Q2` MOSFET coil drivers, `D4`/`D5` flyback diodes, and `10 kΩ` gate pull-downs (`R3`/`R6`)** so both relays fail-safe OFF whenever the 4-pin JST-XH cable is unplugged.

---

## Power Path & Known Issue

- **Active `5.05 V` path:** `+12V` (`J1`) → `U3` (`TPS562200/1` 2 A sync buck, `5.05 V`) → `U4` (`TPS2116DRL` priority ideal-diode MUX, prefers `12 V` buck over `J10` USB-C and blocks reverse current `< 1 µA`) → `U5` (`AP22804AW5` 50 mΩ eFuse + reverse blocking) → `J2` (`HEAD`, `≥ 4.91 V` worst-case at `450 mA`).
- **Simultaneous `12 V` + Carrier USB-C (`J10`) is 100% safe** (`U4` blocks backfeed into your computer while USB serial/flashing remains active).
- **Known Issue (Waveshare AMOLED `H1`):** Waveshare's `ESP32-S3-Touch-AMOLED-1.75` ties its USB-C `VBUS` directly to header `VBUS` without a blocking diode. Unplug `J2` or use a USB power blocker before connecting USB-C directly to the AMOLED while the carrier is powered.

---

## Verification & Fabrication Export

```powershell
& "C:\Program Files\KiCad\10.0\bin\python.exe" scripts\verify.py
pwsh scripts\export.ps1
```
