/**
 * Connects brew_ui (the C view) to a UiPort:
 *   - State / History / Settings from the port -> brew_ui_set_* (only for values that changed)
 *   - brew_ui callbacks -> Commands on the port
 *   - InputEvents (Rotate/Press) -> brew_ui_encoder / brew_ui_press
 *   - the display's WiFi (net::WifiSetup, if attached) -> brew_ui_set_wifi, and the WiFi
 *     screen's choices back to it
 * Converts between core's Celsius and brew_ui's Fahrenheit API. Runs in the LVGL task only.
 */
#pragma once

#include "brew/drivers/interfaces/clock.h"
#include "brew/input.h"
#include "brew/network/brewfather.h"
#include "brew/network/wifi_setup.h"
#include "brew/ports.h"

#include "brew_ui_types.h"

#include "lvgl.h"

struct brew_layout;   // brew_layout.h (brew_ui)

namespace brew::app {

class UiBridge {
public:
    explicit UiBridge(UiPort & port) : port_(port) {}

    /** Builds the UI on `screen` and asks the controller for a full sync. `layout` picks the
     *  screen shape (brew_layout_round, brew_layout_square, ...); nullptr = round. */
    void create(lv_obj_t * screen, const brew_layout * layout = nullptr);

    /** Applies pending State/History. Call every loop iteration, before lv_timer_handler(). */
    void poll(uint32_t now_ms);

    /** Rotate/Press go to the UI. Touch events are ignored here (they go to the LVGL indev). */
    void handle(const InputEvent & e);

    /** The display's WiFi. Without one the UI's WiFi menu item says "unavailable". Same task:
     *  tick the WifiSetup in the loop that calls poll(). */
    void attachWifi(net::WifiSetup * wifi) { wifi_ = wifi; wifi_pushed_ = false; }

    /** The display's internet time. Once it's valid, the controller gets it (SetClock) right
     *  away and every kClockEveryMs, so its day count runs on real time. */
    void attachClock(hal::WallClock * clock) { clock_ = clock; clock_sent_ = false; }

    /** Brewfather logging: poll() ticks it (online = the WiFi is connected), each reading from
     *  the controller is handed to it, and its status goes to Settings › Brewfather. */
    void attachBrewfather(net::Brewfather * bf) { bf_ = bf; bf_pushed_ = false; }
    static constexpr uint32_t kClockEveryMs = 60000;

    /** Factory reset (Settings › Factory reset): wipes `store` (the display's own settings: WiFi,
     *  Brewfather), notes the reset as pending in it and calls `restart`. The controller is sent
     *  FactoryReset with the reset's id until its State shows that id, every kResetEveryMs and
     *  again after the restart (the pending note survives it), so a reset can't get lost on the
     *  cable. Call before the first poll(). */
    void attachReset(hal::SettingsStore * store, void (*restart)(void * user), void * user);
    static constexpr uint32_t kResetEveryMs = 5000;
    /** The reset waiting for the controller to confirm it, 0 = none. */
    uint16_t pendingReset() const { return reset_pending_; }

    /* brew_ui callback targets (called through extern "C" trampolines; `user` = this) */
    static void onSetpointThunk(int mode, float temp_f, void * user);
    static void onModeThunk(int mode, bool paused, void * user);
    static void onUnitsThunk(bool celsius, void * user);
    static void onResetDayThunk(void * user);
    static void onWifiSetupThunk(void * user);
    static void onWifiCancelThunk(void * user);
    static void onWifiForgetThunk(void * user);
    static void onTuningThunk(int what, float value, void * user);
    static void onProfileThunk(int profile, void * user);
    static void onStepThunk(int i, float temp_f, int ramp_h, int hold_h, void * user);
    static void onStepCountThunk(int n, void * user);
    static void onBfCheckThunk(void * user);
    static void onBfPickThunk(int i, void * user);
    static void onBfRunThunk(void * user);
    static void onFactoryResetThunk(void * user);

private:
    struct Shown {
        bool  any = false;
        float temp_f = 0.0f;
        bool  temp_set = false;
        float sp_f[kModeCount] = { 0.0f, 0.0f };
        Mode  mode = Mode::Ferment;
        bool  paused = false;
        bool  celsius = false;
        Action action = Action::Idle;
        Action wanted = Action::Idle;
        uint16_t wait_s = 0;
        bool  tuned = false;
        float heat_diff_c = 0.0f, cool_diff_c = 0.0f, crash_c = 0.0f;
        uint16_t heat_delay_s = 0, cool_delay_s = 0;
        bool  sched_shown = false;
        brew_schedule_t sched = {};
        char  batch[State::kBatchLen] = { 0 };
        uint16_t day = 0;
    };

    void apply(const State & s);
    void apply(const Settings & s);
    void applyHistory(const HistoryChunk & h);

    void pushWifi();
    void sendClock();
    void tickBrewfather();

    UiPort & port_;
    Shown shown_;
    uint32_t now_ = 0;
    void sendReset();
    void checkReset(const State & s);
    hal::SettingsStore * reset_store_ = nullptr;
    void (*restart_)(void * user) = nullptr;
    void * restart_user_ = nullptr;
    uint16_t reset_pending_ = 0;   // the reset the controller hasn't confirmed yet
    uint16_t reset_seen_ = 0;      // the controller's last reset (State.reset_id)
    uint32_t reset_sent_ = 0;
    net::WifiSetup * wifi_ = nullptr;
    net::SetupStatus wifi_shown_;
    bool wifi_pushed_ = false;
    hal::WallClock * clock_ = nullptr;
    net::Brewfather * bf_ = nullptr;
    bool bf_pushed_ = false;
    brew_bf_t bf_shown_ = {};
    char bf_batch_shown_[64] = { 0 };
    bool simulated_ = false;   // demo plant: its readings are never posted to Brewfather
    uint32_t bf_rev_shown_ = 0;
    void importPreview();
    bool clock_sent_ = false;
    uint32_t clock_sent_ms_ = 0;
};

}  // namespace brew::app
