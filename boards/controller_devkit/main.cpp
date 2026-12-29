/**
 * Headless controller board (any ESP32-S3 dev board): temperature probe + two relays, and a
 * UART link to a display board (e.g. env waveshare_amoled175 or crowpanel21_display). No LVGL.
 *
 *   display TX -> controller RX, display RX <- controller TX, common GND.
 *
 * Probe selection (build flags):
 *   BREW_DEMO=1            simulated fermenter (env controller_devkit_demo)
 *   BREW_PROBE_MAX31865=1  PT100/PT1000 via MAX31865 SPI (env controller_devkit_pt100)
 *   (default)              DS18B20 1-Wire on PROBE_PIN (env controller_devkit)
 */
#include <Arduino.h>   // only for setup()/loop() and Serial

#include "brew/controller.h"
#include "brew/drivers/chips/auto_temp_sensor.h"
#include "brew/drivers/chips/filtered_temp_sensor.h"
#include "brew/drivers/chips/max31865.h"
#include "brew/drivers/esp32/ds18b20.h"
#include "brew/drivers/esp32/gpio.h"
#include "brew/drivers/esp32/nvs_settings.h"
#include "brew/drivers/esp32/spi.h"
#include "brew/drivers/esp32/task.h"
#include "brew/drivers/esp32/uart.h"
#include "brew/fake_plant.h"
#include "brew/link.h"

/* ---------------- settings + pins ---------------- */
#ifndef BREW_DEMO
#define BREW_DEMO 0                 /* 1: simulated fermenter instead of a probe */
#endif
#ifndef BREW_PROBE_MAX31865
#define BREW_PROBE_MAX31865 0       /* 1: MAX31865 RTD breakout; 0: DS18B20 1-Wire */
#endif
#ifndef BREW_CARRIER_V2
#define BREW_CARRIER_V2 0           /* 1: Carrier Rev 2 native SPI2 J5 pinout */
#endif

#define PROBE_PIN       5           /* DS18B20 data (4.7 k pull-up to 3V3, J4-3) */
#define HEAT_RELAY_PIN  6
#define COOL_RELAY_PIN  7
#define LINK_UART_PORT  1
#define LINK_UART_TX    17
#define LINK_UART_RX    18
#define LINK_UART_BAUD  115200

/* MAX31865 SPI pins:
 *   Rev 1 Carrier (J5 + J4 + J3, matches hardware/carrier/docs/temp-probe.md):
 *     CS=GPIO2 (J5-6 S2_ID, 10k pull-up R11), MISO/SDO=GPIO5 (J4-3 S1_DATA, leave JP1 open;
 *     override with -DMAX31865_MISO_PIN=4 for J5-3 if DevKit GPIO4 is intact),
 *     SCK/CLK=GPIO15 (J3-5 CH3), MOSI/SDI=GPIO16 (J3-6 CH4).
 *   Rev 2 / Carrier LV (J5 6-pin JST-PH): CS=GPIO10, MOSI=GPIO11, SCK=GPIO12, MISO=GPIO13. */
#if BREW_CARRIER_V2
#define MAX31865_CS_PIN   10
#define MAX31865_MOSI_PIN 11
#define MAX31865_SCK_PIN  12
#define MAX31865_MISO_PIN 13
#else
#ifndef MAX31865_CS_PIN
#define MAX31865_CS_PIN   2
#endif
#ifndef MAX31865_MISO_PIN
#define MAX31865_MISO_PIN 5
#endif
#ifndef MAX31865_SCK_PIN
#define MAX31865_SCK_PIN  15
#endif
#ifndef MAX31865_MOSI_PIN
#define MAX31865_MOSI_PIN 16
#endif
#endif

#ifndef MAX31865_WIRES
#define MAX31865_WIRES 3            /* 2, 3, or 4 */
#endif
#ifndef MAX31865_RREF_OHM
#define MAX31865_RREF_OHM 430.0f    /* 430 ohm (marked 431) for PT100; 4300 for PT1000 */
#endif
#ifndef MAX31865_R0_OHM
#define MAX31865_R0_OHM 100.0f      /* 100 ohm for PT100; 1000 for PT1000 */
#endif

using namespace brew;
using namespace brew::drivers;

namespace {

EspGpioOut heatRelay(HEAT_RELAY_PIN);
EspGpioOut coolRelay(COOL_RELAY_PIN);
NvsSettingsStore settings("brewdial");

EspUartStream uart({ .port = LINK_UART_PORT, .tx = LINK_UART_TX, .rx = LINK_UART_RX, .baud = LINK_UART_BAUD });
StreamPacketLink uartLink(uart);
RemoteUiProxy display(uartLink);

#if BREW_DEMO
FakePlant plant({});
hal::TempSensor & sensor = plant;
hal::DigitalOut & heatOut = plant.heat(&heatRelay);
hal::DigitalOut & coolOut = plant.cool(&coolRelay);
#elif BREW_PROBE_MAX31865
constexpr Max31865::Wires kRtdWires =
    (MAX31865_WIRES == 2) ? Max31865::Wires::Two :
    (MAX31865_WIRES == 4) ? Max31865::Wires::Four :
                            Max31865::Wires::Three;

EspSpiDevice probeSpi({
    .host = 1,   // SPI2_HOST
    .mosi = MAX31865_MOSI_PIN,
    .miso = MAX31865_MISO_PIN,
    .sclk = MAX31865_SCK_PIN,
    .cs = MAX31865_CS_PIN,
    .mode = 1,   // MAX31865 requires SPI mode 1 or 3
    .clock_hz = 200000,   // 200 kHz: clean edges across GY-MAX31865 10k diode level-shifter + cable
});
Max31865 rtdProbe(probeSpi, {
    .r_ref_ohm = MAX31865_RREF_OHM,
    .r0_ohm = MAX31865_R0_OHM,
    .wires = kRtdWires,
    .filter_50hz = false,
    .period_ms = 500,
    .offset_c = 0.0f,
});
/* Unified 6-pin probe port: DS18B20 shares the CS/DATA pin (J5-6: GPIO2 on Rev 1, GPIO10 on Carrier LV).
 * AutoTempSensor tries MAX31865 SPI first, then DS18B20 1-Wire, and re-scans every 2 s on hot-swap. */
EspDs18b20 owProbe({ .pin = MAX31865_CS_PIN, .label = "DS18B20" });
hal::TempSensor * probeCandidates[] = { &rtdProbe, &owProbe };
AutoTempSensor autoProbe(probeCandidates, 2, { .rescan_ms = 2000, .startup_timeout_ms = 2500 });
FilteredTempSensor filteredProbe(autoProbe, { .alpha = 0.20f, .use_median3 = true });
hal::TempSensor & sensor = filteredProbe;
hal::DigitalOut & heatOut = heatRelay;
hal::DigitalOut & coolOut = coolRelay;
#else
EspDs18b20 probe({ .pin = PROBE_PIN });
FilteredTempSensor filteredProbe(probe, { .alpha = 0.20f, .use_median3 = true });
hal::TempSensor & sensor = filteredProbe;
hal::DigitalOut & heatOut = heatRelay;
hal::DigitalOut & coolOut = coolRelay;
#endif

HysteresisLaw law(ChamberDefaults::kHeatDiffF * 5.0f / 9.0f, ChamberDefaults::kCoolDiffF * 5.0f / 9.0f);
/* A glycol pump doesn't need protecting; for a compressor use e.g. { 0, 5 * 60000, 0 }. */
OutputGuard guard(&heatOut, &coolOut, ChamberDefaults::guard());
Controller controller(display, sensor, law, guard, &settings, Controller::Config{});

uint32_t g_last_log_ms = 0;
int g_last_probe_idx = -2;

void logProbeStatus(uint32_t now)
{
#if !BREW_DEMO && BREW_PROBE_MAX31865
    if(autoProbe.activeIndex() != g_last_probe_idx) {
        g_last_probe_idx = autoProbe.activeIndex();
        Serial.printf("[probe] detected: %s (idx=%d)\n", autoProbe.name(), g_last_probe_idx);
    }
#endif
    if(now - g_last_log_ms < 2000) return;
    g_last_log_ms = now;
    const hal::TempReading r = sensor.latest();
#if !BREW_DEMO && BREW_PROBE_MAX31865
    if(r.valid) {
        const float f = r.celsius * 9.0f / 5.0f + 32.0f;
        const float raw_f = autoProbe.latest().celsius * 9.0f / 5.0f + 32.0f;
        if(autoProbe.activeIndex() == 0) {
            Serial.printf("[probe] %s: %.2f C (%.2f F)  [raw=%.2f F R=%.2f ohm adc=%u]\n",
                          sensor.name(), r.celsius, f, raw_f, rtdProbe.lastResistanceOhm(), rtdProbe.lastRaw());
        }
        else {
            Serial.printf("[probe] %s: %.2f C (%.2f F)  [raw=%.2f F]\n",
                          sensor.name(), r.celsius, f, raw_f);
        }
    }
    else {
        Serial.printf("[probe] %s: INVALID (scanning SPI/1-Wire on CS/DATA=GPIO%d...)\n",
                      sensor.name(), MAX31865_CS_PIN);
    }
#else
    if(r.valid) {
        const float f = r.celsius * 9.0f / 5.0f + 32.0f;
        Serial.printf("[probe] %s: %.2f C (%.2f F)\n", sensor.name(), r.celsius, f);
    }
    else {
        Serial.printf("[probe] %s: INVALID (no reading yet)\n", sensor.name());
    }
#endif
}

}  // namespace

void setup()
{
    Serial.begin(115200);
    heatRelay.begin();
    coolRelay.begin();
    settings.begin();
    if(!uartLink.begin()) Serial.println("UART link init failed");
#if !BREW_DEMO && BREW_PROBE_MAX31865
    Serial.printf("Probe: Unified 6-pin AUTO (MAX31865 SPI / DS18B20 1-Wire) CS/DATA=%d SCK=%d MOSI=%d MISO=%d\n",
                  MAX31865_CS_PIN, MAX31865_SCK_PIN, MAX31865_MOSI_PIN, MAX31865_MISO_PIN);
    const bool probe_ok = filteredProbe.begin();
    g_last_probe_idx = autoProbe.activeIndex();
    Serial.printf("  Initial probe detect: %s (%s)\n", probe_ok ? "OK" : "NONE", autoProbe.name());
#elif !BREW_DEMO
    Serial.printf("Probe: DS18B20 on GPIO%d\n", PROBE_PIN);
#else
    Serial.println("Probe: FakePlant (DEMO)");
#endif
    startPeriodic("ctl", [](void * c, uint32_t now) {
        static_cast<Controller *>(c)->tick(now);
        logProbeStatus(now);
    }, &controller, 20);
    Serial.println("BrewDial controller ready");
}

void loop()
{
    vTaskDelete(nullptr);
}
