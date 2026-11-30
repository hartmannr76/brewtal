/**
 * Composition root for the CrowPanel 2.1". Builds the drivers, then hands them to the
 * portable app: brew::Controller (control task) and brew::app::startDisplay (UI + input).
 *
 * Roles (platformio.ini):
 *   crowpanel21          everything on this board (LocalBus between UI and controller)
 *   crowpanel21_display  display only; the controller runs on another board, over UART
 */
#include <Arduino.h>   // only for the setup()/loop() entry points and Serial

#include "board_config.h"

#include "brew/app/runtime.h"
#include "brew/controller.h"
#include "brew/drivers/esp32/http_client.h"
#include "brew/drivers/esp32/http_server.h"
#include "brew/drivers/esp32/sntp_clock.h"
#include "brew/drivers/esp32/udp_responder.h"
#include "brew/drivers/esp32/wifi.h"
#include "brew/network/brewfather.h"
#include "brew/network/captive_dns.h"
#include "esp_log.h"
#include "brew/network/setup_portal.h"
#include "brew/network/wifi_setup.h"
#include "brew/drivers/esp32/ds18b20.h"
#include "brew/drivers/esp32/i2c.h"
#include "brew/drivers/esp32/ledc_backlight.h"
#include "brew/drivers/esp32/nvs_settings.h"
#include "brew/drivers/esp32/pcnt_encoder.h"
#include "brew/drivers/esp32/rgb_panel.h"
#include "brew/drivers/esp32/st7701.h"
#include "brew/drivers/esp32/uart.h"
#include "brew/drivers/esp32/task.h"
#include "brew/drivers/chips/cst8xx.h"
#include "brew/drivers/chips/mcp23008.h"
#include "brew/drivers/chips/pcf8574.h"
#include "brew/fake_plant.h"
#include "brew/link.h"
#include "brew/local_bus.h"
#include "lvgl.h"   // version banner only

#ifndef BREW_ROLE_DISPLAY
#define BREW_ROLE_DISPLAY 0
#endif

using namespace brew;
using namespace brew::drivers;

#if BREW_BENCH
/* The UI benchmark (boards/bench/bench_hooks.cpp, compiled only in env crowpanel21_bench). Only
 * declared here: an #include would make PlatformIO's library finder pull the bench library into
 * every build. */
void benchUiStarted(app::UiBridge & ui, lv_display_t * disp, net::WifiSetup * wifi);
void benchUiLoop(uint32_t now_ms);
#endif
#if BREW_BF_SPIKE
void bfSpikeStart();   // boards/bftest/bf_spike.cpp (env crowpanel21_bftest only)
#endif

namespace {

/* ---------------- buses + expanders ---------------- */
EspI2cBus i2c({ .port = 0, .sda = I2C_SDA_PIN, .scl = I2C_SCL_PIN, .hz = 100000 });
Pcf8574 pcf(i2c, PCF8574_ADDR, /* input mask */ 1u << PCF_KNOB_SWITCH);

/* ---------------- display + input ---------------- */
EspRgbPanel::Config panelConfig()
{
    EspRgbPanel::Config c;
    c.width = 480;
    c.height = 480;
    c.spi_cs = 16;
    c.spi_sck = 2;
    c.spi_sda = 1;
    c.init = kSt7701Type5Init;
    c.init_len = kSt7701Type5InitLen;
    c.de = 40;
    c.vsync = 7;
    c.hsync = 15;
    c.pclk = 41;
    const int r[5] = { 46, 3, 8, 18, 17 }, g[6] = { 14, 13, 12, 11, 10, 9 }, b[5] = { 5, 45, 48, 47, 21 };
    for(int i = 0; i < 5; i++) c.r[i] = r[i], c.b[i] = b[i];
    for(int i = 0; i < 6; i++) c.g[i] = g[i];
    c.pclk_hz = 12000000;
    c.hsync_pulse = 4, c.hsync_back = 20, c.hsync_front = 10;
    c.vsync_pulse = 4, c.vsync_back = 20, c.vsync_front = 10;
    c.swap_rb = true;   // this panel's wiring wants R and B swapped (Elecrow's driver did it per pixel)
    c.bounce_buffer_px = 480 * 20;
    c.draw_lines = 48;
    return c;
}
EspRgbPanel panel(panelConfig());
EspLedcBacklight backlight({ .pin = BACKLIGHT_PIN });
Cst8xxTouch touch(i2c, { .addr = TOUCH_ADDR, .width = 480, .height = 480, .x_offset = 0,
                         .y_offset = TOUCH_Y_OFFSET, .swap_xy = false, .mirror_x = false,
                         .mirror_y = false, .nack_means_released = false });
EspPcntEncoder encoder({ .pin_a = ENCODER_A_PIN, .pin_b = ENCODER_B_PIN });

/* ---------------- WiFi (setup page, internet time) ---------------- */
EspWifi wifi;
NvsSettingsStore wifiSettings("brew_wifi");   // the display's own settings namespace
net::WifiSetup wifiSetup(wifi, &wifiSettings, net::WifiSetup::Config{});
net::SetupPortal portal(wifiSetup);
EspHttpServer http;
EspHttpClient httpClient;   // Brewfather (TLS memory in PSRAM)
net::Brewfather brewfather(httpClient, &wifiSettings);
/* The setup network's DNS: every name is the device, so phones find the setup page. */
size_t answerDns(void *, const uint8_t * in, size_t n, const uint8_t src[4], uint8_t * out, size_t cap)
{
    static const uint8_t kIp[4] = { 192, 168, 4, 1 };
    static int logged = 0;
    net::DnsQuestion q;
    const size_t len = net::captiveDnsAnswer(in, n, src, kIp, 30, out, cap, &q);
    if(q.name[0] && logged < 40) {   // the phone's internet checks, for the serial log
        logged++;
        ESP_LOGI("brew.dns", "%u.%u.%u.%u asked for %s (type %d)%s", src[0], src[1], src[2], src[3], q.name, q.type,
                 len ? "" : ": ignored");
    }
    return len;
}
EspUdpResponder dns(53, answerDns, nullptr);
EspSntpClock wallClock;

#if !BREW_ROLE_DISPLAY
/* ---------------- controller side ---------------- */
Mcp23008 relays(i2c, MCP23008_ADDR, (1u << MCP_PIN_HEAT) | (1u << MCP_PIN_COOL));
NvsSettingsStore settings("brewdial");
LocalBus bus;

#if BREW_DEMO
FakePlant plant({});
hal::TempSensor & sensor = plant;
hal::DigitalOut & heatOut = plant.heat(&relays.out(MCP_PIN_HEAT));   // LEDs still show the state
hal::DigitalOut & coolOut = plant.cool(&relays.out(MCP_PIN_COOL));
#elif PROBE_PIN < 0
/* No probe wired yet: the controller sees no reading, keeps both outputs off, and the dial
 * says the probe is missing. Set PROBE_PIN in board_config.h once it's wired. */
class NoProbe final : public hal::TempSensor {
public:
    bool begin() override { return true; }
    void update(uint32_t) override {}
    hal::TempReading latest() const override { return {}; }
    const char * name() const override { return "no-probe"; }
} probe;
hal::TempSensor & sensor = probe;
#else
EspDs18b20 probe({ .pin = PROBE_PIN });
hal::TempSensor & sensor = probe;
#endif
#if !BREW_DEMO
hal::DigitalOut & heatOut = relays.out(MCP_PIN_HEAT);
hal::DigitalOut & coolOut = relays.out(MCP_PIN_COOL);
#endif

HysteresisLaw law(ChamberDefaults::kHeatDiffF * 5.0f / 9.0f, ChamberDefaults::kCoolDiffF * 5.0f / 9.0f);   // see ChamberDefaults
OutputGuard guard(&heatOut, &coolOut, ChamberDefaults::guard());   // 3 min restart delay per relay

Controller::Config controllerConfig()
{
    Controller::Config c;
    c.period_ms = CONTROL_PERIOD_MS;
    c.history_period_ms = HISTORY_PERIOD_MS;
    return c;
}
Controller controller(bus, sensor, law, guard, &settings, controllerConfig());
UiPort & uiPort = bus;
#else
/* ---------------- display-only: controller is on another board ---------------- */
EspUartStream uart({ .port = LINK_UART_PORT, .tx = LINK_UART_TX, .rx = LINK_UART_RX, .baud = LINK_UART_BAUD });
StreamPacketLink uartLink(uart);
RemoteControllerProxy remote(uartLink);
UiPort & uiPort = remote;
#endif

void lcdPowerOffAfterInit()
{
    pcf.write(PCF_LCD_POWER, false);   // as in Elecrow's sketch
}

}  // namespace

void setup()
{
    Serial.begin(115200);
    delay(100);
    Serial.printf("BrewDial (CrowPanel 2.1\"%s): Arduino-ESP32 %s, LVGL %d.%d.%d, PSRAM %u KB\n",
                  BREW_ROLE_DISPLAY ? ", display only" : "", ESP_ARDUINO_VERSION_STR, LVGL_VERSION_MAJOR,
                  LVGL_VERSION_MINOR, LVGL_VERSION_PATCH, static_cast<unsigned>(ESP.getPsramSize() / 1024));
    if(ESP.getPsramSize() == 0) {
        Serial.println("FATAL: no PSRAM. Check board_build.arduino.memory_type = qio_opi");
        for(;;) delay(1000);
    }

    i2c.begin();
    i2c.scan();
    if(!pcf.begin()) Serial.println("PCF8574 not found");

    /* LCD power + reset, touch reset (all on the expander) */
    pcf.write(PCF_LCD_POWER, true);  delayMs(100);
    pcf.write(PCF_LCD_RST, true);    delayMs(100);
    pcf.write(PCF_LCD_RST, false);   delayMs(120);
    pcf.write(PCF_LCD_RST, true);    delayMs(120);
    pcf.write(PCF_TOUCH_RST, true);  delayMs(100);
    pcf.write(PCF_TOUCH_RST, false); delayMs(120);
    pcf.write(PCF_TOUCH_RST, true);  delayMs(120);
    pcf.write(PCF_TOUCH_INT, true);  delayMs(120);

#if !BREW_ROLE_DISPLAY
    settings.begin();
    if(!relays.begin()) Serial.println("MCP23008 not answering yet (outputs retry on every write)");
    startPeriodic("ctl", [](void * c, uint32_t now) { static_cast<Controller *>(c)->tick(now); }, &controller, 20);
#else
    if(!uartLink.begin()) Serial.println("UART link init failed");
#endif

    app::DisplayConfig d;
    d.panel = &panel;
    d.settings = &wifiSettings;   // a factory reset wipes them
    d.backlight = &backlight;
    d.backlight_level = BACKLIGHT_LEVEL;
    d.touch = &touch;
    d.encoder = &encoder;
    d.button = &pcf.in(PCF_KNOB_SWITCH);
    d.knob.counts_per_detent = ENCODER_COUNTS_PER_DETENT;
    d.knob.invert = ENCODER_INVERT;
    d.refresh_ms = REFRESH_MS;
    d.after_first_frame = lcdPowerOffAfterInit;
    d.wifi = &wifiSetup;
    d.portal = &portal;
    d.http = &http;
    d.brewfather = &brewfather;
    d.clock = &wallClock;
#if BREW_BENCH
    d.ui_started = benchUiStarted;   // boards/bench/bench_hooks.cpp
    d.ui_loop = benchUiLoop;
#endif
    wifiSettings.begin();
    if(!httpClient.begin()) Serial.println("HTTP client failed to start (no Brewfather)");
    app::startDisplay(d, uiPort);
    dns.begin();     // after startDisplay: it brought up the network stack
    wallClock.begin();
#if BREW_BF_SPIKE
    bfSpikeStart();
#endif

    Serial.println("BrewDial ready");
}

void loop()
{
    vTaskDelete(nullptr);   // everything runs in the brew tasks
}
