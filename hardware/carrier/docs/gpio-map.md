# GPIO map (ESP32-S3-DevKitC-1 N16R8 on the carrier)

The controller firmware is env `controller_devkit`, with its pins in `boards/controller_devkit/main.cpp`. Net names
are the schematic's. "No firmware yet" means the carrier wires the pin but no env uses it yet.

| GPIO | U1 pin | Net | Function | Firmware |
| --- | --- | --- | --- | --- |
| 1 | 26 | S1_ID | J4 sensor module ID (ADC1, 10k pull-up) | No firmware yet |
| 2 | 27 | S2_ID | J5 sensor module ID (ADC1, 10k pull-up) | `MAX31865_CS_PIN 2` (`controller_devkit_pt100`) |
| 4 | 4 | S2_DATA | J5 1-Wire data (JP2 pull-up) | Optional `MAX31865_MISO_PIN 4` (JP2 open) |
| 5 | 5 | S1_DATA | J4 1-Wire data (JP1 pull-up): the probe | `PROBE_PIN 5` (DS18B20) / `MAX31865_MISO_PIN 5` (`controller_devkit_pt100`, JP1 open) |
| 6 | 6 | HEAT_EN | Q1 -> K1 heat relay, active high | `HEAT_RELAY_PIN 6` |
| 7 | 7 | COOL_EN | Q2 -> K2 cool relay, active high | `COOL_RELAY_PIN 7` |
| 8 | 12 | SDA | I2C: J4, J5, J6, U2 (4.7k pull-up R12) | No firmware yet |
| 9 | 15 | SCL | I2C (4.7k pull-up R13) | No firmware yet |
| 10 | 16 | AUX1 | J2-7, spare to the head | No firmware yet |
| 11 | 17 | AUX2 | J2-8, spare to the head | No firmware yet |
| 12 | 18 | EXP_INT | U2 INT (no pull-up on the board) | No firmware yet |
| 13 | 19 | EXP_RST | U2 RESET, 10k pull-down (R14): U2 stays in reset until this pin drives high | No firmware yet |
| 15 | 8 | CH3 | J3-5, spare output | `MAX31865_SCK_PIN 15` (`controller_devkit_pt100`) |
| 16 | 9 | CH4 | J3-6, spare output | `MAX31865_MOSI_PIN 16` (`controller_devkit_pt100`) |
| 17 | 10 | HEAD_TX | UART1 TX to the head (J2-5) | `LINK_UART_TX 17`, port 1, 115200 |
| 18 | 11 | HEAD_RX | UART1 RX from the head (J2-6) | `LINK_UART_RX 18` |

The relay outputs start low (`EspGpioOut` defaults to off), and R3/R6 hold the gates low before the firmware runs.

## Firmware vs carrier

As of commit 40d6c6a:

- **Match:** heat 6, cool 7, probe 5, link TX 17 / RX 18 (UART1, 115200) in `boards/controller_devkit/main.cpp` all
  match the carrier.
- **Probe pull-up:** the firmware expects a 4.7k pull-up on the DS18B20 data line. On the carrier, that's R8, which is
  only connected when **JP1 is closed**.
- **Not used by firmware yet:** sensor 2 (GPIO4), the ID pins (GPIO1/2), I2C (GPIO8/9), U2 (GPIO12/13), AUX1/2
  (GPIO10/11) and CH3/CH4 (GPIO15/16).
- **Optional MAX31865 probe module:** GPIO2 (CS), GPIO5 (SDO, `J4-3`, `JP1` open; or GPIO4 on `J5-3` via `-DMAX31865_MISO_PIN=4`), GPIO15 (CLK) and GPIO16 (SDI). Supported
  by env `controller_devkit_pt100` (`BREW_PROBE_MAX31865=1`). See [temp-probe.md](temp-probe.md).
- **Head side of the link.** Both display envs use UART1 on GPIO43 (TX) / GPIO44 (RX) of their own board:
  `boards/crowpanel21/board_config.h` (env `crowpanel21_display`, pins still marked TODO, unconfirmed on the unit) and
  `boards/waveshare_amoled175/board_config.h`. The head cable crosses the lines: head TX (43) -> J2-6 (HEAD_RX, GPIO18),
  head RX (44) <- J2-5 (HEAD_TX, GPIO17). J2-1/2 supply 5 V to the head, and GND is shared.

## GPIOs to avoid

| GPIO | Why |
| --- | --- |
| 0, 3, 45, 46 | Strapping pins: their level at reset picks the boot mode, JTAG source and flash voltage. GPIO0 is the BOOT button |
| 19, 20 | USB D- / D+, used by the DevKit's native USB port |
| 26-32 | Inside the module, used by the SPI flash. Not on the headers |
| 35, 36, 37 | Used by the octal PSRAM on N16R8 modules. On the headers, but not usable |
| 43, 44 | UART0 TX/RX, wired to the DevKit's USB-to-UART bridge (console, flashing) |
| 38 or 48 | The DevKit's RGB LED (GPIO48 on v1.0 boards, GPIO38 on v1.1) |
| 39-42 | JTAG (MTCK/MTDO/MTDI/MTMS). Usable, but left free on the carrier |

The schematic marks GPIO0, 3, 19, 20, 35-37, 45 and 46 as avoided. GPIO14, 21, 38-42, 47 and 48 are free and not
connected.

The ID inputs (GPIO1/2) are on ADC1 on purpose: ADC2 can't be used while WiFi is on.
