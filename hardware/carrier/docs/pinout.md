# Pinout

From `brewdial-carrier.kicad_sch` (nets) and `brewdial-carrier.kicad_pcb` (positions). Net names drop the
schematic's leading `/`. Directions are seen from the carrier: **out** means the carrier drives it. Positions are
layout mm (top-left corner (0, 0), +y down). On every header, pin 1 is the square pad.

Headers J2, J3, J4, J5 and J9 are vertical 2.54 mm columns side by side at y 65 and below, with pin 1 at the top
(smallest y).

## Mains terminals (Metz RT02703HBLC footprint, 7.5 mm pitch)

All three are in one column at x 13, with the wire entry facing the left board edge. Pin 1 is at the top.

| Terminal | Pin | Net | Voltage | Notes |
| --- | --- | --- | --- | --- |
| J1 mains in (y 59-74) | 1 | L_IN | 120 VAC | L from the plug cord. Feeds F1 and F2 |
| | 2 | N | 120 VAC | Also goes to J7-2, J8-2, PS1 and RV1 |
| | 3 | PE | earth | Also goes to J7-3 and J8-3 |
| J7 heat outlet (y 11-26) | 1 | HEAT_H | 120 VAC switched | From K1 pin 14, via F1 8 A |
| | 2 | N | | |
| | 3 | PE | earth | |
| J8 cool outlet (y 35-50) | 1 | COOL_H | 120 VAC switched | From K2 pin 14, via F1 8 A |
| | 2 | N | | |
| | 3 | PE | earth | |

## J2: display head (1x8, x 53.4)

| Pin | Net | ESP32 GPIO | Dir | Voltage | Notes |
| --- | --- | --- | --- | --- | --- |
| 1 | +5V_HEAD | | out | 5 V | +5V via D3 and F3 (500 mA PTC) |
| 2 | +5V_HEAD | | out | 5 V | |
| 3 | GND | | | 0 V | |
| 4 | GND | | | 0 V | |
| 5 | HEAD_TX | GPIO17 | out | 3.3 V | Controller UART1 TX. Goes to the head's RX |
| 6 | HEAD_RX | GPIO18 | in | 3.3 V | Controller UART1 RX. Comes from the head's TX |
| 7 | AUX1 | GPIO10 | in/out | 3.3 V | Spare. No firmware use yet |
| 8 | AUX2 | GPIO11 | in/out | 3.3 V | Spare. No firmware use yet |

## J3: aux out (1x6, x 57)

| Pin | Net | ESP32 GPIO | Dir | Voltage | Notes |
| --- | --- | --- | --- | --- | --- |
| 1 | +5V | | out | 5 V | Main rail, after D1. No fuse |
| 2 | +3V3 | | out | 3.3 V | From the DevKit's regulator |
| 3 | GND | | | 0 V | |
| 4 | GND | | | 0 V | |
| 5 | CH3 | GPIO15 | out | 3.3 V | Spare channel 3, e.g. an external relay module. No firmware use yet |
| 6 | CH4 | GPIO16 | out | 3.3 V | Spare channel 4. No firmware use yet |

## J4 / J5: sensor ports (1x6, x 60.6 / 64.2)

| Pin | J4 net (GPIO) | J5 net (GPIO) | Dir | Voltage | Notes |
| --- | --- | --- | --- | --- | --- |
| 1 | +3V3 | +3V3 | out | 3.3 V | |
| 2 | GND | GND | | 0 V | |
| 3 | S1_DATA (GPIO5) | S2_DATA (GPIO4) | in/out | 3.3 V | 1-Wire data. 4.7k (R8/R9) pull-up to 3V3 when JP1/JP2 is closed |
| 4 | SDA (GPIO8) | SDA (GPIO8) | in/out | 3.3 V | Shared I2C bus. 4.7k pull-up (R12) |
| 5 | SCL (GPIO9) | SCL (GPIO9) | out | 3.3 V | Shared I2C bus. 4.7k pull-up (R13) |
| 6 | S1_ID (GPIO1) | S2_ID (GPIO2) | in | 3.3 V | Module ID: 10k (R10/R11) to 3V3 here, and the sensor module supplies a resistor to GND. Read with the ADC |

## J6: Qwiic (JST SH 4-pin, top edge at x 58)

| Pin | Net | ESP32 GPIO | Dir | Voltage | Notes |
| --- | --- | --- | --- | --- | --- |
| 1 | GND | | | 0 V | Qwiic black |
| 2 | +3V3 | | out | 3.3 V | Qwiic red |
| 3 | SDA | GPIO8 | in/out | 3.3 V | Qwiic blue |
| 4 | SCL | GPIO9 | out | 3.3 V | Qwiic yellow |

## J9: expansion (1x4, x 67.8)

Only works with U2 fitted, which it isn't on v1.

| Pin | Net | Source | Dir | Voltage | Notes |
| --- | --- | --- | --- | --- | --- |
| 1 | EXP_GP0 | U2 GP0 | in/out | 3.3 V | MCP23008 pin |
| 2 | EXP_GP1 | U2 GP1 | in/out | 3.3 V | MCP23008 pin |
| 3 | GND | | | 0 V | |
| 4 | +3V3 | | out | 3.3 V | |

U2's GP2-GP7 are not connected.

## Jumpers (1x2 headers, open by default)

| Jumper | Position | Pin 1 | Pin 2 | Closed means |
| --- | --- | --- | --- | --- |
| JP1 | 64, 38.3 (vertical) | +3V3 | S1_PU (R8) | 4.7k pull-up on S1_DATA (J4-3, GPIO5). Close it for a DS18B20 with no pull-up of its own |
| JP2 | 64, 44.5 (vertical) | +3V3 | S2_PU (R9) | 4.7k pull-up on S2_DATA (J5-3, GPIO4) |
| JP3 | 85, 7.5 (horizontal) | +5V | DEVKIT_5V | Bypasses D2 so the DevKit's USB can power +5V for **bring-up**. Close it only with mains unplugged. With J1 powered, PS1 and the computer's USB port would both drive +5V. D1 still stops USB from back-feeding PS1 |

## Test points (all on the LV side)

TP1-TP13 are bare 1.5 mm pads, not on the BOM. TP14-TP16 are Keystone GND loops.

| Ref | Net | Silk label | x, y | Notes |
| --- | --- | --- | --- | --- |
| TP1 | +5V_PS | PSU | 60, 93.5 | PS1 output, before D1 |
| TP2 | +5V | 5V | 63.5, 93.5 | Main rail |
| TP3 | DEVKIT_5V | DEV | 69.8, 88 | DevKit 5V pin, after D2 |
| TP4 | +5V_HEAD | HEAD | 60, 88 | After F3 |
| TP5 | +3V3 | 3V3 | 67, 93.5 | |
| TP6 | Q1_G | Q1_G | 80, 13 | Heat gate, after R2 |
| TP7 | Q2_G | Q2_G | 83.5, 13 | Cool gate, after R5 |
| TP8 | K1_COIL | K1_COIL | 80, 16.8 | Q1 drain. Near 0 V when the coil is on, 5 V when off |
| TP9 | K2_COIL | K2_COIL | 83.5, 16.8 | Q2 drain |
| TP10 | SDA | SDA | 92.5, 13 | |
| TP11 | SCL | SCL | 96, 13 | |
| TP12 | EXP_INT | INT | 63.5, 88 | U2 INT / GPIO12 |
| TP13 | EXP_RST | RST | 67, 88 | U2 RESET / GPIO13 |
| TP14 | GND | GND | 88.5, 15 | Loop by the relay drivers |
| TP15 | GND | GND | 55.5, 94.5 | Loop by the supply |
| TP16 | GND | GND | 55.5, 88.5 | Loop by the headers |

## DevKit socket pins in use (U1)

U1 is two 1x22 female headers, rows 25.4 mm apart. Pin 1 is at (73.1, 36), at the antenna end, and the USB end
points to the bottom edge. Pins 1-22 are the left row (Espressif's header "J1"), and pins 23-44 are the right row
(x 98.5, Espressif's "J3"). Don't confuse these with the carrier's own J1 and J3.

| U1 pin | DevKit signal | Net | Used for |
| --- | --- | --- | --- |
| 1, 2 | 3V3 | +3V3 | 3.3 V rail for the whole LV side |
| 4 | GPIO4 | S2_DATA | J5 sensor data |
| 5 | GPIO5 | S1_DATA | J4 sensor data (the probe) |
| 6 | GPIO6 | HEAT_EN | Q1, K1 heat relay |
| 7 | GPIO7 | COOL_EN | Q2, K2 cool relay |
| 8 | GPIO15 | CH3 | J3-5 |
| 9 | GPIO16 | CH4 | J3-6 |
| 10 | GPIO17 | HEAD_TX | J2-5 |
| 11 | GPIO18 | HEAD_RX | J2-6 |
| 12 | GPIO8 | SDA | I2C |
| 15 | GPIO9 | SCL | I2C |
| 16 | GPIO10 | AUX1 | J2-7 |
| 17 | GPIO11 | AUX2 | J2-8 |
| 18 | GPIO12 | EXP_INT | U2 INT |
| 19 | GPIO13 | EXP_RST | U2 RESET |
| 21 | 5V | DEVKIT_5V | Power into the DevKit, from +5V via D2 |
| 22, 23, 43, 44 | GND | GND | |
| 26 | GPIO1 | S1_ID | J4-6 |
| 27 | GPIO2 | S2_ID | J5-6 |

Every other DevKit pin is not connected: RST, GPIO0, 3, 14, 19, 20, 21, 35-42, 43/44 (TX/RX), 45-48.
