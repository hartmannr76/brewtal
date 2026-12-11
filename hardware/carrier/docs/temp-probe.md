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

The module's header, from the VIN end: VIN, 3V3, GND, CLK, SDO, SDI, CS, RDY.

The carrier has no SPI port, so the SPI signals go to spare pins and the ESP32-S3's GPIO matrix routes the SPI
peripheral to them. Pin numbers are from [pinout.md](pinout.md).

| MAX31865 | Carrier pin | Net | GPIO | Notes |
| --- | --- | --- | --- | --- |
| VIN | J5-1 | +3V3 | | |
| GND | J5-2 | GND | | |
| CS | J5-6 | S2_ID | GPIO2 | R11 10k pull-up to 3V3 keeps CS high (deselected) until the firmware drives it |
| SDO | J5-3 | S2_DATA | GPIO4 | Module to ESP32 (MISO). **Leave JP2 open**, so R9 isn't on the line |
| CLK | J3-5 | CH3 | GPIO15 | |
| SDI | J3-6 | CH4 | GPIO16 | ESP32 to module (MOSI) |
| 3V3 | not connected | | | The module's 3V3 pin is its regulator's output, not an input |
| RDY | not connected | | | The firmware can poll the conversion instead |

**Trade-off:** this takes sensor port 2 (J5) and the aux outputs CH3/CH4 (J3). Sensor port 1 (J4), I2C and Qwiic
(J6) stay free.

## Bring-up check

With the probe plugged in and the module unpowered, RTD+ to RTD− should read **~108–110 Ω** at room temperature.
RTD− is tied to F− by the "2/3 Wire" jumper, so this measures through the jack, the plug and the probe.

## Firmware status

Not supported yet. `controller_devkit` still expects a DS18B20 on GPIO5 (J4, `PROBE_PIN 5`). A MAX31865
`hal::TempSensor` driver (on SPI, in `lib/drivers/esp32` or as a portable chip driver) and the wiring in
`boards/controller_devkit/main.cpp` are still to do.
