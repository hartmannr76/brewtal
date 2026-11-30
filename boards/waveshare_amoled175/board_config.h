/**
 * Waveshare ESP32-S3-Touch-AMOLED-1.75 (466x466 round AMOLED, no knob) + an external rotary encoder
 * (an ALPS-style hollow-shaft encoder around the display). Every pin and part number for this board
 * lives here or in main.cpp, nowhere else.
 *
 * Hardware (from Waveshare's repo: HARDWARE_REFERENCE.md and the ESP-IDF BSP
 * waveshare__esp32_s3_touch_amoled_1_75; NOT yet run on a real board):
 *   - ESP32-S3R8 (8 MB octal PSRAM in package), 16 MB flash
 *   - CO5300 AMOLED over QSPI: CS 12, CLK 38, D0..D3 4..7, RST 39 (TE 13 unused). The visible
 *     466 columns start at column 6; writes must be 2-px aligned. No backlight pin: brightness is
 *     panel command 0x51.
 *   - CST9217 touch at 0x5A on I2C (SDA 15, SCL 14), RST 40, INT 11 (read on INT).
 *     The BSP mirrors X and Y.
 *   - Also on that I2C bus, unused here: AXP2101 PMIC 0x34 (left at its power-on rails, as the BSP
 *     does), TCA9554 expander 0x20, QMI8658 IMU, PCF85063 RTC, ES8311/ES7210 audio.
 *   - 8-pin header: VBUS, GND, 3V3, GPIO44 (U0RXD), GPIO43 (U0TXD), GPIO17, GPIO18, GPIO16.
 *     Those five GPIOs are all the board has free, and they're 3.3 V only (not 5 V tolerant).
 *     GPIO17/18 go to the GNSS module on the -G variant: use a board without it.
 *
 * So this board is a display: the encoder takes GPIO16/17/18 and the controller board
 * (env controller_devkit) links on GPIO43/44. The _demo env runs a simulated fermenter here.
 */
#pragma once

/* ---------------- settings (overridable with -D in platformio.ini) ---------------- */
#ifndef BREW_DEMO
#define BREW_DEMO 0              /* 1: simulated fermenter on this board, no link: env waveshare_amoled175_demo */
#endif
#ifndef BREW_BENCH
#define BREW_BENCH 0             /* 1: run the UI benchmark after boot: env waveshare_amoled175_bench */
#endif
#ifndef ENCODER_INVERT
#define ENCODER_INVERT 0         /* 1 if turning clockwise lowers the target */
#endif
/* Quadrature edges per detent (the driver counts all 4 edges of a cycle): 4 when the encoder has
 * as many detents as pulses per turn (e.g. 15/15, 20/20), 2 when it has twice as many (30/15).
 * Check your encoder's datasheet. */
#ifndef ENCODER_COUNTS_PER_DETENT
#define ENCODER_COUNTS_PER_DETENT 4
#endif
#define BRIGHTNESS_LEVEL     204      /* 0..255 (AMOLED 0x51) */
#define REFRESH_MS           16       /* LVGL refresh period */

/* ---------------- pins ---------------- */
#define LCD_CS_PIN           12
#define LCD_CLK_PIN          38
#define LCD_D0_PIN           4
#define LCD_D1_PIN           5
#define LCD_D2_PIN           6
#define LCD_D3_PIN           7
#define LCD_RST_PIN          39
#define I2C_SDA_PIN          15
#define I2C_SCL_PIN          14
#define TOUCH_RST_PIN        40
#define TOUCH_INT_PIN        11       /* the chip pulls it low with each new report */

/* Encoder on the header: A and B to GPIO16/17, the common pin to GND; the push switch (if it has
 * one) between GPIO18 and GND. Internal pull-ups are on; -1 = no push switch (tap the screen). */
#define ENCODER_A_PIN        16
#define ENCODER_B_PIN        17
#define ENCODER_SW_PIN       18

/* Link to the controller board on the header's U0TXD/U0RXD pins, driven by UART1 (the console is
 * USB). The boot ROM prints on GPIO43 for a moment at reset; the link's framing drops it.
 * Cross the wires: GPIO43 (TX) -> controller RX, GPIO44 (RX) <- controller TX, and join the GNDs. */
#define LINK_UART_PORT       1
#define LINK_UART_TX         43
#define LINK_UART_RX         44
#define LINK_UART_BAUD       115200

/* ---------------- I2C parts ---------------- */
#define TOUCH_ADDR           0x5A
