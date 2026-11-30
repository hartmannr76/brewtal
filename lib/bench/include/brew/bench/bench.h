/**
 * Frame statistics and the UI benchmark. Only in bench builds (env crowpanel21_bench, wired by
 * boards/bench/bench_hooks.cpp through DisplayConfig's UI hooks) and host tools (bench_check);
 * normal firmware never compiles it (check_rules.py: no library may include brew/bench/).
 *
 * FrameMeter listens to LVGL's display events and adds every drawn frame (render + flush time,
 * area invalidated, area actually rendered) to the windows registered with it, so several
 * readers (the heartbeat, the benchmark) can each keep their own totals. On the device a frame's
 * time is measured; on the host (sim/harness) it's estimated from the rendered area by a cost
 * model fitted to device runs (setCostModel), since the PC's own speed says nothing.
 *
 * Bench drives the UI through UiBridge::handle() exactly as the knob does, through a fixed
 * script, and logs one line per phase:
 *
 *   BENCH phase=turn_down ms=4801 frames=118 fps=24.6 avg_ms=23 max_ms=41 px_per_frame=80112
 *         rendered_px_per_frame=61200
 *   BENCH done
 *
 * tools/device_bench.py flashes a bench build, reads these lines and keeps a history;
 * sim/harness/bench_check.cpp runs the same script on the host for presubmit.
 * Runs in the LVGL (UI) task only.
 */
#pragma once

#include "lvgl.h"

#include <cstdint>

namespace brew::net {
class WifiSetup;
}
namespace brew::app {
class UiBridge;
}

namespace brew::bench {

struct FrameWindow {
    uint32_t frames = 0;
    uint64_t sum_us = 0;
    uint32_t max_us = 0;
    uint64_t inv_px = 0;        // area invalidated (overlaps count twice)
    uint64_t rendered_px = 0;   // area rendered and flushed
    uint64_t wait_us = 0;       // time the renderer sat waiting for the panel to take a buffer
    uint64_t lag_sum_us = 0;    // finger -> screen: from when the finger was where a frame shows it
    uint32_t lag_n = 0;         //   to that frame being drawn (FrameMeter::fingerRead)
    uint32_t lag_max_us = 0;
    void clear() { *this = FrameWindow{}; }
};

class FrameMeter {
public:
    using MicrosFn = int64_t (*)();
    /** Estimated device time for a frame that rendered `px` pixels (host runs). */
    struct CostModel {
        double base_us = 0.0;
        double us_per_px = 0.0;
    };
    static constexpr int kMaxWindows = 4;

    void attach(lv_display_t * disp, MicrosFn micros);
    bool add(FrameWindow * w);
    void remove(FrameWindow * w);
    /** Frames are timed by the model instead of the clock from now on. */
    void setCostModel(const CostModel & m) { model_ = m; modelled_ = true; }
    /** The pointer indev just handed LVGL a finger position that was current at `finger_us`.
        The next frame that starts after this is the first that can show it. */
    void fingerRead(int64_t finger_us);
    int64_t nowUs() const { return micros_ ? micros_() : 0; }

    /** Frames drawn so far, and the last one's time (us). */
    uint32_t frames() const { return frames_; }
    uint32_t lastFrameUs() const { return last_us_; }

private:
    static void onEvent(lv_event_t * e);

    MicrosFn micros_ = nullptr;
    FrameWindow * win_[kMaxWindows] = {};
    int64_t start_us_ = 0;
    bool rendered_ = false;
    uint64_t frame_px_ = 0;
    int64_t wait_start_us_ = 0;
    int64_t finger_us_ = -1;       // oldest finger position read but not drawn yet (-1: none)
    int64_t finger_read_us_ = 0;
    uint64_t frame_wait_us_ = 0;
    uint32_t frames_ = 0, last_us_ = 0;
    CostModel model_;
    bool modelled_ = false;
};

class Bench {
public:
    using LogFn = void (*)(const char * line);

    Bench(app::UiBridge & ui, FrameMeter & meter, LogFn log, net::WifiSetup * wifi = nullptr);
    ~Bench();
    Bench(const Bench &) = delete;
    Bench & operator=(const Bench &) = delete;

    /** Call every UI loop iteration, before lv_timer_handler(). */
    void step(uint32_t now_ms);
    bool done() const { return phase_ >= kPhaseCount; }

    static constexpr uint32_t kWarmupMs = 4000;   // boot settles (backgrounds finish rendering)

private:
    enum Phase : int { Warmup, Idle, TurnUp, SettleUp, TurnDown, SettleDown, Spin, SettleSpin, Menu,
                       RingDrag, SettleRing, ListDrag, SettleList, FullRedraw, Layers, kPhaseCount };
    void begin(Phase p, uint32_t now);
    void finish(uint32_t now);
    bool layersStep(uint32_t now);   // true when every layer case ran
    void finger(int32_t x, int32_t y, bool down);
    void fingerOnRing(float temp_f, bool down);
    static void fingerReadCb(lv_indev_t * indev, lv_indev_data_t * data);

    /* a virtual finger: an LVGL pointer like the touch panel's, driven by the script */
    lv_indev_t * finger_ = nullptr;
    int32_t fx_ = 0, fy_ = 0;
    bool fdown_ = false;
    int64_t fset_us_ = 0;        // when the finger got where it is
    bool fnew_ = false;          // moved since LVGL last read it
    void layersApply(bool hide);

    /* Layers: the home screen redrawn in full with parts of it hidden, to price each part.
       Cases: everything, nothing (the screen's own black fill), each top-level part alone,
       then everything but one part (top-level parts and their children). */
    static constexpr int kMaxParts = 48;
    static constexpr uint32_t kCaseMs = 1500;
    lv_obj_t * parts_[kMaxParts] = {};
    int depth_[kMaxParts] = {};
    int nparts_ = 0;
    int case_ = -1;       // -1: not started
    uint32_t case_t0_ = 0;
    uint32_t rehides_ = 0;   // parts the UI showed again mid-case (that case's numbers are suspect)

    app::UiBridge & ui_;
    FrameMeter & meter_;
    LogFn log_;
    net::WifiSetup * wifi_;
    FrameWindow win_;
    int phase_ = -1;
    uint32_t t0_ = 0;     // phase start
    int acts_ = 0;        // scripted actions done in this phase
};

}  // namespace brew::bench
