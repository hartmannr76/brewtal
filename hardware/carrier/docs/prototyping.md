# Pre-carrier prototypes

> **These are the breadboard setups used BEFORE the carrier board.** They're here for reference, and to bring up a
> board without a carrier. On a carrier, use [pinout.md](pinout.md) and [gpio-map.md](gpio-map.md) instead.

Pins come from the firmware as of commit 40d6c6a. If a pin map in `boards/` changes, the firmware wins.

## 1. Split: controller DevKit + display head over UART

The topology the carrier is built for. Env `controller_devkit` (or `controller_devkit_demo`: simulated fermenter, no
probe) runs on a bare ESP32-S3-DevKitC-1. A display board runs the UI and links to it.

Controller (`boards/controller_devkit/main.cpp`):

| DevKit GPIO | Wire to |
| --- | --- |
| 5 | DS18B20 data, with a 4.7k pull-up to 3V3 |
| 6 | Heat relay module input (active high) |
| 7 | Cool relay module input (active high) |
| 17 (UART1 TX) | Display RX |
| 18 (UART1 RX) | Display TX |
| GND | Display GND, probe GND, relay module GND |

The link runs at 115200 baud, and the TX/RX lines cross. Display side, either:

- **CrowPanel 2.1** (env `crowpanel21_display`): UART1 on GPIO43 (TX) / GPIO44 (RX)
  (`boards/crowpanel21/board_config.h`). Those pins are still marked TODO: check they're free on your unit.
- **Waveshare AMOLED 1.75** (env `waveshare_amoled175`): UART1 on GPIO43 (TX) / GPIO44 (RX) on its 8-pin header.
  An external encoder goes on A = GPIO16, B = GPIO17, push = GPIO18, with common to GND
  (`boards/waveshare_amoled175/board_config.h`). The header pins are 3.3 V only. Use a board without the GNSS option
  (-G), which takes GPIO17/18.

## 2. AMOLED all-in-one (demo)

Env `waveshare_amoled175_demo`: the controller and UI both run on the Waveshare AMOLED 1.75 with a **simulated**
fermenter. There's no probe, no relays and no link. The only wiring is the external encoder (GPIO16/17/18 as above).
The board's own display, touch (CST9217 on I2C SDA 15 / SCL 14, INT 11, RST 40) and QSPI panel are on-board.

## 3. CrowPanel all-in-one

Env `crowpanel21` (or `crowpanel21_demo`, simulated): the controller and UI both run on the CrowPanel 2.1
(`boards/crowpanel21/board_config.h`).

| What | Pins / address |
| --- | --- |
| Relay or LED outputs | MCP23008 at 0x20 on the CrowPanel's I2C connector (SDA 38 / SCL 39): **GP4 = heat, GP5 = cool** |
| Shared I2C bus | Also carries the CST826 touch (0x15) and PCF8574 (0x21) on-board |
| Probe | `PROBE_PIN -1`: no probe wired. The dial shows NO READING and the outputs stay off. Set the pin once a DS18B20 is wired |
| Knob | Encoder A/B on GPIO42/4, push via PCF8574 P5 (on-board) |

The carrier's U2 is also an MCP23008 at 0x20, but it's a separate part on the controller's own I2C bus. On the
carrier, the relays run directly from GPIO6/7, not through an expander.
