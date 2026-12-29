# PT100 temperature probe (MAX31865 module)

A planned probe module: a 3-wire PT100 read by a GY-MAX31865 board (an Adafruit-clone layout, SPI). The module sits
in the LV zone of the box, and the probe plugs into a 3.5 mm jack on the box wall at the probe gland.

```mermaid
flowchart LR
    PROBE["3-wire PT100 probe<br/>3.5 mm TRS plug"] --> JACK["TRRS jack breakout<br/>T, R1, R2, S<br/>(box wall, probe gland)"]
    JACK -- "R1, S, T" --> MAX["GY-MAX31865<br/>F+, RTD+, F-"]
    MAX -- "SPI on GPIO matrix<br/>3V3, GND, CS, SDO, CLK, SDI" --> CAR["Carrier<br/>J5 (sensor port 2) + J3 (aux out)"]
```

## Which plug contact is which

Measured by Ricky on 2026-12-07, with the probe plugged into the jack breakout:

| Pins | Reading |
| --- | --- |
| R1–S | ~0–1 Ω |
| R2–S | ~0 Ω (the plug's sleeve bridges them) |
| R1–R2 | ~0–1 Ω |
| T–S, T–R1, T–R2 | ~108 Ω each |

So the pair of leads on one end of the RTD is **R1 + S**, and the single lead on the other end is **T**. About 108 Ω is
a PT100 at room temperature.

## Jack to MAX31865 terminals

The MAX31865's screw terminals, top to bottom, are F+, RTD+, RTD−, F−.

| Jack | MAX31865 terminal |
| --- | --- |
| R1 | F+ |
| S | RTD+ |
| T | F− |
| R2 | not connected |

RTD− has no wire of its own: the "2/3 Wire" jumper ties it to F−.

## MAX31865 jumpers for 3-wire

- Bridge **"2/3 Wire"**.
- On **"24 | 3"**, cut the trace to 24 and bridge 3.
- Leave **"2 Wire"** open.
- Rref must be **430 Ω** (marked `431` or `4300`) for a PT100. `432` or `4301` means the board is the PT1000 version.

## MAX31865 header to the carrier

![Rev 1 Temp Probe Wiring Reference](wiring/temp-probes-v1.png)

The module's header, from the VIN end: VIN, GND, 3V3, CLK, SDO, SDI, CS, RDY.

The carrier has no SPI port, so the SPI signals go to spare pins and the ESP32-S3's GPIO matrix routes the SPI
peripheral to them. Pin numbers are from [pinout.md](pinout.md).

| MAX31865 | Carrier pin | Net | GPIO | Notes |
| --- | --- | --- | --- | --- |
| VIN | not connected | | | Use `VIN` only when powering from `+5V` (on `+3V3` the clone's LDO drops ~0.3 V) |
| GND | J5-2 | GND | | |
| 3V3 | J5-1 | +3V3 | | Direct 3.3 V supply (bypasses the breakout's onboard LDO; **never connect `+5V` here**) |
| CLK | J3-5 | CH3 | GPIO15 | |
| SDO | J4-3 | S1_DATA | GPIO5 | Module to ESP32 (MISO). **Leave JP1 open**, so R8 isn't on the line. *(Bench DevKit has an open solder joint on GPIO4; boards with working GPIO4 can use J5-3 with `-DMAX31865_MISO_PIN=4` and JP2 open.)* |
| SDI | J3-6 | CH4 | GPIO16 | ESP32 to module (MOSI) |
| CS | J5-6 | S2_ID | GPIO2 | R11 10k pull-up to 3V3 keeps CS high (deselected) until the firmware drives it |
| RDY | not connected | | | The firmware polls the conversion instead |

**Trade-off (Rev 1 carrier):** this splits across J5, J4-3, and J3 (`CH3`/`CH4`) because Rev 1 has no dedicated SPI header. I2C and Qwiic (`J6`) stay free. On **Carrier LV** (`hardware/carrier-lv/`), all 6 lines (`3V3`, `GND`, `CLK`, `SDO`, `SDI`, `CS`) live on a single 6-pin JST-PH (`J5`) matching the breakout header 1-to-1 on native SPI2 (`GPIO10–13`).

## Bring-up check

With the probe plugged in and the module unpowered, RTD+ to RTD− should read **~108–110 Ω** at room temperature.
RTD− is tied to F− by the "2/3 Wire" jumper, so this measures through the jack, the plug and the probe.

## Firmware status

Verified on bench hardware in env `controller_devkit_pt100` (`-DBREW_PROBE_MAX31865=1`, streaming live PT100 temperature over UART to the Waveshare AMOLED 1.75" display):

- Portable chip driver: `lib/drivers/chips/include/brew/drivers/chips/max31865.h` (`Max31865`, non-blocking 1-shot state
  machine with VBIAS off between reads and Callendar–Van Dusen conversion)
- ESP-IDF SPI wrapper: `lib/drivers/esp32/include/brew/drivers/esp32/spi.h` (`EspSpiDevice`, SPI Mode 1, 200 kHz)
- Board wiring: `boards/controller_devkit/main.cpp` defaults to the Rev 1 bench wiring above (`CS=2, MISO=5, SCK=15,
  MOSI=16`, 3-wire, `Rref=430 Ω`, `R0=100 Ω`; override with `-DMAX31865_MISO_PIN=4` for `J5-3` or `-DBREW_CARRIER_V2=1`
  for Carrier LV / Rev 2). Default env `controller_devkit` continues to use DS18B20 on GPIO5 (`J4-3`).
