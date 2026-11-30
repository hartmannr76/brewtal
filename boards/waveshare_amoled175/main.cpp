/**
 * Composition root for the Waveshare ESP32-S3-Touch-AMOLED-1.75 with an external encoder.
 * Builds the drivers, then hands them to the portable app (brew::app::startDisplay).
 *
 * Roles (platformio.ini):
 *   waveshare_amoled175       display only; the controller (probe + relays) is another board
 *                             (env controller_devkit), over UART on the header
 *   waveshare_amoled175_demo  a simulated fermenter on this board (LocalBus), no link
 *
 * !! Not yet run on hardware: pins and the panel init come from Waveshare's BSP (board_config.h).
 */
#include <Arduino.h>   // only for the setup()/loop() entry points and Serial

#include "board_config.h"

#include "brew/app/runtime.h"
#include "brew/controller.h"
#include "brew/drivers/esp32/gpio.h"
#include "brew/drivers/esp32/http_client.h"
#include "brew/drivers/esp32/http_server.h"
#include "brew/drivers/esp32/i2c.h"
#include "brew/drivers/esp32/lcd_init.h"
#include "brew/drivers/esp32/nvs_settings.h"
#include "brew/drivers/esp32/pcnt_encoder.h"
#include "brew/drivers/esp32/qspi_panel.h"
#include "brew/drivers/esp32/sntp_clock.h"
#include "brew/drivers/esp32/task.h"
#include "brew/drivers/esp32/uart.h"
#include "brew/drivers/esp32/udp_responder.h"
#include "brew/drivers/esp32/wifi.h"
#include "brew/drivers/chips/cst92xx.h"
#include "brew/fake_plant.h"
#include "brew/link.h"
#include "brew/local_bus.h"
#include "brew/network/brewfather.h"
#include "brew/network/captive_dns.h"
#include "brew/network/setup_portal.h"
#include "brew/network/wifi_setup.h"
#include "esp_log.h"
#include "lvgl.h"   // version banner only

using namespace brew;
using namespace brew::drivers;

#if BREW_BENCH
/* The UI benchmark (boards/bench/bench_hooks.cpp, compiled only in env waveshare_amoled175_bench).
 * Only declared here: an #include would pull the bench library into every build. */
void benchUiStarted(app::UiBridge & ui, lv_display_t * disp, net::WifiSetup * wifi);
void benchUiLoop(uint32_t now_ms);
#endif

namespace {

/* ---------------- display ---------------- */
/* CO5300 init, from Waveshare's BSP (lcd_init_cmds), except brightness (0x51) starts at 0: the
 * runtime raises it once the first frame is on the glass, so the panel's power-on RAM never shows. */
const LcdInitCmd kCo5300Init[] = {
    { 0xFE, 1, { 0x20 }, 0 },
    { 0x19, 1, { 0x10 }, 0 },
    { 0x1C, 1, { 0xA0 }, 0 },
    { 0xFE, 1, { 0x00 }, 0 },
    { 0xC4, 1, { 0x80 }, 0 },
    { 0x3A, 1, { 0x55 }, 0 },                        // RGB565
    { 0x35, 1, { 0x00 }, 0 },                        // tearing-effect line on
    { 0x53, 1, { 0x20 }, 0 },                        // brightness control on
    { 0x51, 1, { 0x00 }, 0 },                        // brightness 0 until the first frame
    { 0x63, 1, { 0xFF }, 0 },
    { 0x2A, 4, { 0x00, 0x06, 0x01, 0xD7 }, 0 },      // columns 6..471
    { 0x2B, 4, { 0x00, 0x00, 0x01, 0xD1 }, 600 },    // rows 0..465
    { 0x11, 0, { 0 }, 600 },                         // sleep out
    { 0x29, 0, { 0 }, 0 },                           // display on
};

EspQspiPanel panel({ .width = 466, .height = 466, .spi_host = 1, .cs = LCD_CS_PIN, .clk = LCD_CLK_PIN,
                     .d0 = LCD_D0_PIN, .d1 = LCD_D1_PIN, .d2 = LCD_D2_PIN, .d3 = LCD_D3_PIN,
                     .rst = LCD_RST_PIN, .pclk_hz = 40000000, .init = kCo5300Init,
                     .init_len = sizeof(kCo5300Init) / sizeof(kCo5300Init[0]), .draw_lines = 40,
                     .x_gap = 6, .y_gap = 0, .align = 2 });
EspQspiBrightness brightness(panel);

/* ---------------- touch + encoder ---------------- */
EspI2cBus i2c({ .port = 0, .sda = I2C_SDA_PIN, .scl = I2C_SCL_PIN, .hz = 400000 });
EspGpioOut touchReset(TOUCH_RST_PIN, true);
EspGpioEdge touchInt(TOUCH_INT_PIN);   // read the chip only when it signals (see cst92xx.h)
Cst92xxTouch touch(i2c, { .addr = TOUCH_ADDR, .width = 466, .height = 466, .x_offset = 0, .y_offset = 0,
                          .swap_xy = false, .mirror_x = true, .mirror_y = true }, &touchInt);
EspPcntEncoder encoder({ .pin_a = ENCODER_A_PIN, .pin_b = ENCODER_B_PIN });
#if ENCODER_SW_PIN >= 0
EspGpioIn knobSwitch(ENCODER_SW_PIN, /* pullup */ true);
#endif

/* ---------------- WiFi (setup page, internet time, Brewfather) ---------------- */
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

#if BREW_DEMO
/* ---------------- simulated fermenter on this board ---------------- */
LocalBus bus;
NvsSettingsStore settings("brewdial");
FakePlant plant({});
HysteresisLaw law(ChamberDefaults::kHeatDiffF * 5.0f / 9.0f, ChamberDefaults::kCoolDiffF * 5.0f / 9.0f);
OutputGuard guard(&plant.heat(), &plant.cool(), ChamberDefaults::guard());
Controller controller(bus, plant, law, guard, &settings, Controller::Config{});
UiPort & uiPort = bus;
#else
/* ---------------- display only: the controller is on another board ---------------- */
EspUartStream uart({ .port = LINK_UART_PORT, .tx = LINK_UART_TX, .rx = LINK_UART_RX, .baud = LINK_UART_BAUD });
StreamPacketLink uartLink(uart);
RemoteControllerProxy remote(uartLink);
UiPort & uiPort = remote;
#endif

}  // namespace

void setup()
{
    Serial.begin(115200);
    delay(100);
    Serial.printf("BrewDial (Waveshare AMOLED 1.75\"%s): Arduino-ESP32 %s, LVGL %d.%d.%d, PSRAM %u KB\n",
                  BREW_DEMO ? ", demo" : ", display only", ESP_ARDUINO_VERSION_STR, LVGL_VERSION_MAJOR,
                  LVGL_VERSION_MINOR, LVGL_VERSION_PATCH, static_cast<unsigned>(ESP.getPsramSize() / 1024));
    if(ESP.getPsramSize() == 0) {
        Serial.println("FATAL: no PSRAM. Check board_build.arduino.memory_type = qio_opi");
        for(;;) delay(1000);
    }

    /* touch reset (as the BSP: 10 ms low, then let it boot) */
    touchReset.begin();
    touchReset.write(false); delayMs(10);
    touchReset.write(true);  delayMs(50);
    i2c.begin();
    i2c.scan();
    if(!touchInt.begin()) Serial.println("touch INT pin setup failed");
#if ENCODER_SW_PIN >= 0
    knobSwitch.begin();
#endif

#if BREW_DEMO
    settings.begin();
    startPeriodic("ctl", [](void * c, uint32_t now) { static_cast<Controller *>(c)->tick(now); }, &controller, 20);
#else
    if(!uartLink.begin()) Serial.println("UART link init failed");
#endif

    app::DisplayConfig d;
    d.panel = &panel;
    d.settings = &wifiSettings;   // a factory reset wipes them
    d.backlight = &brightness;
    d.backlight_level = BRIGHTNESS_LEVEL;
    d.touch = &touch;
    d.encoder = &encoder;
#if ENCODER_SW_PIN >= 0
    d.button = &knobSwitch;
#endif
    d.knob.counts_per_detent = ENCODER_COUNTS_PER_DETENT;
    d.knob.invert = ENCODER_INVERT;
    d.refresh_ms = REFRESH_MS;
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

    Serial.println("BrewDial ready");
}

void loop()
{
    vTaskDelete(nullptr);   // everything runs in the brew tasks
}
