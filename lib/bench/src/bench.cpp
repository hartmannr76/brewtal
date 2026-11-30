#include "brew/bench/bench.h"

#include "brew/app/lvgl_port.h"
#include "brew/app/ui_bridge.h"
#include "brew/input.h"
#include "brew/network/wifi_setup.h"

#include <cmath>
#include <cstdio>
#include <cstring>

namespace brew::bench {

/* ------------------------------------------------------------------ FrameMeter */

void FrameMeter::attach(lv_display_t * disp, MicrosFn micros)
{
    micros_ = micros;
    lv_display_add_event_cb(disp, onEvent, LV_EVENT_ALL, this);
}

bool FrameMeter::add(FrameWindow * w)
{
    for(FrameWindow *& slot : win_)
        if(!slot) {
            slot = w;
            return true;
        }
    return false;
}

void FrameMeter::remove(FrameWindow * w)
{
    for(FrameWindow *& slot : win_)
        if(slot == w) slot = nullptr;
}

void FrameMeter::onEvent(lv_event_t * e)
{
    auto * m = static_cast<FrameMeter *>(lv_event_get_user_data(e));
    switch(lv_event_get_code(e)) {
        case LV_EVENT_REFR_START:
            m->start_us_ = m->micros_ ? m->micros_() : 0;
            m->rendered_ = false;
            m->frame_px_ = 0;
            m->frame_wait_us_ = 0;
            break;
        case LV_EVENT_FLUSH_WAIT_START:
            m->wait_start_us_ = m->micros_ ? m->micros_() : 0;
            break;
        case LV_EVENT_FLUSH_WAIT_FINISH:
            if(m->micros_) m->frame_wait_us_ += static_cast<uint64_t>(m->micros_() - m->wait_start_us_);
            break;
        case LV_EVENT_FLUSH_START: {
            const auto * a = static_cast<const lv_area_t *>(lv_event_get_param(e));
            if(a) m->frame_px_ += static_cast<uint64_t>(lv_area_get_width(a)) * static_cast<uint64_t>(lv_area_get_height(a));
            break;
        }
        case LV_EVENT_RENDER_START:
            m->rendered_ = true;
            break;
        case LV_EVENT_INVALIDATE_AREA: {
            const auto * a = static_cast<const lv_area_t *>(lv_event_get_param(e));
            if(!a) break;
            const uint64_t px = static_cast<uint64_t>(lv_area_get_width(a)) * static_cast<uint64_t>(lv_area_get_height(a));
            for(FrameWindow * w : m->win_)
                if(w) w->inv_px += px;
            break;
        }
        case LV_EVENT_REFR_READY: {
            if(!m->rendered_) break;   // nothing was redrawn this cycle
            if(m->finger_us_ >= 0 && m->start_us_ >= m->finger_read_us_ && m->micros_) {
                /* on the host the clock stands still during a frame: add the frame's modelled time */
                const int64_t end_us = m->modelled_
                                           ? m->start_us_ + static_cast<int64_t>(m->model_.base_us +
                                                                                 m->model_.us_per_px * static_cast<double>(m->frame_px_))
                                           : m->micros_();
                const uint32_t lag = static_cast<uint32_t>(end_us - m->finger_us_);
                for(FrameWindow * w : m->win_) {
                    if(!w) continue;
                    w->lag_sum_us += lag;
                    w->lag_n++;
                    if(lag > w->lag_max_us) w->lag_max_us = lag;
                }
                m->finger_us_ = -1;
            }
            const uint32_t us = m->modelled_
                                    ? static_cast<uint32_t>(m->model_.base_us + m->model_.us_per_px * static_cast<double>(m->frame_px_))
                                    : static_cast<uint32_t>(m->micros_() - m->start_us_);
            m->frames_++;
            m->last_us_ = us;
            for(FrameWindow * w : m->win_) {
                if(!w) continue;
                w->frames++;
                w->sum_us += us;
                w->rendered_px += m->frame_px_;
                w->wait_us += m->frame_wait_us_;
                if(us > w->max_us) w->max_us = us;
            }
            break;
        }
        default:
            break;
    }
}

void FrameMeter::fingerRead(int64_t finger_us)
{
    if(finger_us_ >= 0) return;   // an older position still waits for its frame
    finger_us_ = finger_us;
    finger_read_us_ = nowUs();
}

/* ------------------------------------------------------------------ Bench */

namespace {
const char * const kName[] = { "warmup", "idle", "turn_up", "settle", "turn_down", "settle", "spin", "settle",
                               "menu", "ring_drag", "settle", "list_drag", "settle", "full_redraw", "layers" };
constexpr uint32_t kStepMs = 300;    // knob detents, like a steady hand
constexpr int kSteps = 16;           // 8 F in half-degree steps
constexpr uint32_t kSpinMs = 60;     // a quick flick: detents faster than frames
constexpr int kSpinSteps = 24;       // 12 up, 12 back down
}  // namespace

Bench::Bench(app::UiBridge & ui, FrameMeter & meter, LogFn log, net::WifiSetup * wifi)
    : ui_(ui), meter_(meter), log_(log), wifi_(wifi)
{
    meter_.add(&win_);
}

Bench::~Bench()
{
    meter_.remove(&win_);
    if(finger_) lv_indev_delete(finger_);
}

void Bench::begin(Phase p, uint32_t now)
{
    phase_ = p;
    t0_ = now;
    acts_ = 0;
    win_.clear();
}

void Bench::finish(uint32_t now)
{
    const bool measured = phase_ != Warmup && phase_ != SettleUp && phase_ != SettleDown && phase_ != SettleSpin &&
                          phase_ != SettleRing && phase_ != SettleList && phase_ != Layers;
    if(measured) {
        const uint32_t ms = now - t0_;
        char line[260];
        const uint32_t f = win_.frames;
        std::snprintf(line, sizeof(line),
                      "BENCH phase=%s ms=%u frames=%u fps=%.1f avg_ms=%.1f max_ms=%.1f px_per_frame=%u "
                      "rendered_px_per_frame=%u",
                      kName[phase_], static_cast<unsigned>(ms), static_cast<unsigned>(f), ms ? f * 1000.0 / ms : 0.0,
                      f ? win_.sum_us / 1000.0 / f : 0.0, win_.max_us / 1000.0,
                      static_cast<unsigned>(f ? win_.inv_px / f : 0), static_cast<unsigned>(f ? win_.rendered_px / f : 0));
        if(win_.lag_n) {   /* finger phases: how far behind the finger the screen is */
            const size_t n = std::strlen(line);
            std::snprintf(line + n, sizeof(line) - n, " lag_ms=%.1f lag_max_ms=%.1f", win_.lag_sum_us / 1000.0 / win_.lag_n,
                          win_.lag_max_us / 1000.0);
        }
        log_(line);
    }
    begin(static_cast<Phase>(phase_ + 1), now);
    if(done()) log_("BENCH done");
}

void Bench::step(uint32_t now)
{
    if(done()) return;
    if(phase_ < 0) {
        log_("BENCH start");
        begin(Warmup, now);
    }
    const uint32_t t = now - t0_;
    switch(phase_) {
        case Warmup:   /* a first start opens WiFi setup: close it so the home screen is measured */
            if(wifi_ && wifi_->setupOpen()) wifi_->cancelSetup(now);
            if(t >= kWarmupMs) finish(now);
            break;
        case Idle:
            if(t >= 5000) finish(now);
            break;
        case TurnUp:
        case TurnDown:
            if(acts_ < kSteps && t >= static_cast<uint32_t>(acts_) * kStepMs) {
                ui_.handle(InputEvent::rotate(phase_ == TurnUp ? 1 : -1));
                acts_++;
            }
            if(t >= kSteps * kStepMs) finish(now);
            break;
        case Spin:
            if(acts_ < kSpinSteps && t >= static_cast<uint32_t>(acts_) * kSpinMs) {
                ui_.handle(InputEvent::rotate(acts_ < kSpinSteps / 2 ? 1 : -1));
                acts_++;
            }
            if(t >= kSpinSteps * kSpinMs + 200) finish(now);
            break;
        case SettleUp:
        case SettleDown:
        case SettleSpin:   /* the adjusted target commits (BREW_COMMIT_MS) and the screen calms down */
            if(t >= 3500) finish(now);
            break;
        case Menu:   /* open, walk down to Previous, close: two view fades and five moves (Ferment, Cold
                        crash, Pause, Profile, Settings, Previous: a new menu row needs one more here) */
            if(acts_ == 0) {
                ui_.handle(InputEvent::press());
                acts_++;
            }
            else if(acts_ < 6 && t >= 1000 + static_cast<uint32_t>(acts_ - 1) * kStepMs) {
                ui_.handle(InputEvent::rotate(1));
                acts_++;
            }
            else if(acts_ == 6 && t >= 2500) {
                ui_.handle(InputEvent::press());
                acts_++;
            }
            if(t >= 3500) finish(now);
            break;
        case RingDrag: {   /* a finger on the dial's ring (well inside the bezel, where the panel tracks it):
                              down at 60 F, round to 70 F in 1.5 s, back to 62 F, lift */
            float tf;
            if(t < 1500) tf = 60.0f + 10.0f * static_cast<float>(t) / 1500.0f;
            else if(t < 2700) tf = 70.0f - 8.0f * static_cast<float>(t - 1500) / 1200.0f;
            else tf = 62.0f;
            fingerOnRing(tf, t < 2800);
            if(t >= 3000) finish(now);
            break;
        }
        case SettleRing:
            if(t >= 2000) finish(now);
            break;
        case ListDrag: {   /* tap the middle (opens the menu), drag the list up slowly, then flick it down */
            lv_display_t * d = lv_display_get_default();
            const int32_t n = d ? lv_display_get_horizontal_resolution(d) : 480;
            const int32_t c = n / 2, span = n * 90 / 240;
            const int32_t ti = static_cast<int32_t>(t);
            if(ti < 80) finger(c, c, true);
            else if(ti < 1000) finger(c, c, false);
            else if(ti < 2200) finger(c, c + span / 2 - span * (ti - 1000) / 1200, true);   // slow drag up
            else if(ti < 2400) finger(c, c - span / 2, true);                                // hold
            else if(ti < 3600) finger(c, c - span / 2, false);                               // lift; it snaps
            else if(ti < 3700) finger(c, c - span / 4 + span * (ti - 3600) / 120, true);     // flick down
            else finger(c, c - span / 4 + span * 100 / 120, false);
            if(t >= 5200) finish(now);
            break;
        }
        case SettleList:   /* back to the dial with the knob: Previous is the last row */
            if(acts_ < 12 && t >= static_cast<uint32_t>(acts_) * 60) {
                ui_.handle(InputEvent::rotate(1));
                acts_++;
            }
            else if(acts_ == 12 && t >= 1200) {
                ui_.handle(InputEvent::press());
                acts_++;
            }
            if(t >= 2500) finish(now);
            break;
        case FullRedraw:   /* the worst case: every frame redraws the whole screen */
            lv_obj_invalidate(lv_screen_active());
            if(t >= 3000) finish(now);
            break;
        case Layers:
            if(layersStep(now)) finish(now);
            break;
        default:
            break;
    }
}

/* ------------------------------------------------------------------ Finger */

void Bench::fingerReadCb(lv_indev_t * indev, lv_indev_data_t * data)
{
    auto * b = static_cast<Bench *>(lv_indev_get_user_data(indev));
    data->point.x = b->fx_;
    data->point.y = b->fy_;
    data->state = b->fdown_ ? LV_INDEV_STATE_PRESSED : LV_INDEV_STATE_RELEASED;
    if(b->fnew_ && b->fdown_) b->meter_.fingerRead(b->fset_us_);
    b->fnew_ = false;
}

void Bench::finger(int32_t x, int32_t y, bool down)
{
    if(!finger_) {
        finger_ = lv_indev_create();
        lv_indev_set_type(finger_, LV_INDEV_TYPE_POINTER);
        lv_indev_set_user_data(finger_, this);
        lv_indev_set_read_cb(finger_, fingerReadCb);
        lv_timer_set_period(lv_indev_get_read_timer(finger_), app::LvglPort::kTouchReadMs);   // as the panel's
    }
    if(x == fx_ && y == fy_ && down == fdown_) return;
    fx_ = x;
    fy_ = y;
    fdown_ = down;
    fset_us_ = meter_.nowUs();
    fnew_ = true;
}

/* 30..80 F swept clockwise from 135 degrees (layout_round), at 80/240 of the screen from the middle */
void Bench::fingerOnRing(float temp_f, bool down)
{
    lv_display_t * d = lv_display_get_default();
    const float n = static_cast<float>(d ? lv_display_get_horizontal_resolution(d) : 480);
    const float a = (135.0f + 270.0f * (temp_f - 30.0f) / 50.0f) * 3.14159265f / 180.0f;
    const float r = 80.0f * n / 240.0f;
    finger(static_cast<int32_t>(std::lround(n / 2.0f + r * std::cos(a))),
           static_cast<int32_t>(std::lround(n / 2.0f + r * std::sin(a))), down);
}

/* ------------------------------------------------------------------ Layers */

/* Hides (or shows again) what the current case leaves out. Re-applied every step, since the
 * layout may show a part again on a model change; those are counted. */
void Bench::layersApply(bool hide)
{
    lv_obj_t * scr = lv_screen_active();
    lv_obj_t * root = lv_obj_get_child_count(scr) ? lv_obj_get_child(scr, 0) : nullptr;
    if(!root) return;
    auto set = [&](lv_obj_t * o, bool h) {
        if(h && !lv_obj_has_flag(o, LV_OBJ_FLAG_HIDDEN)) {
            lv_obj_add_flag(o, LV_OBJ_FLAG_HIDDEN);
            return true;
        }
        if(!h) lv_obj_remove_flag(o, LV_OBJ_FLAG_HIDDEN);
        return false;
    };
    int fixed = 0;
    if(case_ == 1) fixed += set(root, hide);   // nothing: the screen's own fill
    const int nonly = [&] { int n = 0; for(int i = 0; i < nparts_; i++) n += depth_[i] == 1; return n; }();
    if(case_ >= 2 && case_ < 2 + nonly) {   // one top-level part alone
        int k = case_ - 2, seen = 0;
        for(int i = 0; i < nparts_; i++)
            if(depth_[i] == 1 && seen++ != k) fixed += set(parts_[i], hide);
    }
    else if(case_ >= 2 + nonly && case_ < 2 + nonly + nparts_) {   // all but one part
        fixed += set(parts_[case_ - 2 - nonly], hide);
    }
    if(hide && fixed && case_t0_ != 0xFFFFFFFFu) rehides_ += fixed;
}

bool Bench::layersStep(uint32_t now)
{
    if(case_ < 0) {   /* list the parts that are showing now: root's children and theirs */
        lv_obj_t * scr = lv_screen_active();
        lv_obj_t * root = lv_obj_get_child_count(scr) ? lv_obj_get_child(scr, 0) : nullptr;
        nparts_ = 0;
        if(!root) return true;
        const uint32_t n = lv_obj_get_child_count(root);
        for(uint32_t i = 0; i < n && nparts_ < kMaxParts; i++) {
            lv_obj_t * c = lv_obj_get_child(root, static_cast<int32_t>(i));
            if(lv_obj_has_flag(c, LV_OBJ_FLAG_HIDDEN)) continue;
            parts_[nparts_] = c;
            depth_[nparts_++] = 1;
            const uint32_t nc = lv_obj_get_child_count(c) <= 8 ? lv_obj_get_child_count(c) : 0;   // not tiled ones
            for(uint32_t j = 0; j < nc && nparts_ < kMaxParts; j++) {
                lv_obj_t * g = lv_obj_get_child(c, static_cast<int32_t>(j));
                if(lv_obj_has_flag(g, LV_OBJ_FLAG_HIDDEN)) continue;
                parts_[nparts_] = g;
                depth_[nparts_++] = 2;
            }
        }
        char line[160];
        for(int i = 0; i < nparts_; i++) {
            lv_area_t a;
            lv_obj_get_coords(parts_[i], &a);
            std::snprintf(line, sizeof(line), "BENCH part=%d depth=%d parent=%d x=%d y=%d w=%d h=%d children=%u opa=%u", i,
                          depth_[i], depth_[i] == 1 ? -1 : [&] { for(int k = i; k >= 0; k--) if(depth_[k] == 1) return k; return -1; }(),
                          static_cast<int>(a.x1), static_cast<int>(a.y1), static_cast<int>(lv_area_get_width(&a)),
                          static_cast<int>(lv_area_get_height(&a)), static_cast<unsigned>(lv_obj_get_child_count(parts_[i])),
                          static_cast<unsigned>(lv_obj_get_style_opa(parts_[i], LV_PART_MAIN)));
            log_(line);
        }
        case_ = 0;
        case_t0_ = now;
        rehides_ = 0;
        win_.clear();
    }
    int nonly = 0;
    for(int i = 0; i < nparts_; i++) nonly += depth_[i] == 1;
    const int ncases = 2 + nonly + nparts_;

    layersApply(true);
    lv_obj_invalidate(lv_screen_active());
    if(now - case_t0_ < kCaseMs) return false;

    /* this case is done: report it, undo it, start the next */
    char what[24];
    if(case_ == 0) std::snprintf(what, sizeof(what), "all");
    else if(case_ == 1) std::snprintf(what, sizeof(what), "none");
    else if(case_ < 2 + nonly) {
        int k = case_ - 2, seen = 0, idx = -1;
        for(int i = 0; i < nparts_ && idx < 0; i++)
            if(depth_[i] == 1 && seen++ == k) idx = i;
        std::snprintf(what, sizeof(what), "only_%d", idx);
    }
    else std::snprintf(what, sizeof(what), "without_%d", case_ - 2 - nonly);
    const uint32_t ms = now - case_t0_, f = win_.frames;
    char line[200];
    std::snprintf(line, sizeof(line),
                  "BENCH layer=%s frames=%u fps=%.1f avg_ms=%.1f wait_ms=%.1f draw_ms=%.1f px_per_frame=%u rehides=%u", what,
                  static_cast<unsigned>(f), ms ? f * 1000.0 / ms : 0.0, f ? win_.sum_us / 1000.0 / f : 0.0,
                  f ? win_.wait_us / 1000.0 / f : 0.0, f ? (win_.sum_us - win_.wait_us) / 1000.0 / f : 0.0,
                  static_cast<unsigned>(f ? win_.rendered_px / f : 0), static_cast<unsigned>(rehides_));
    log_(line);
    layersApply(false);
    case_++;
    case_t0_ = now;
    rehides_ = 0;
    win_.clear();
    if(case_ < ncases) {
        /* the first step of a case hides its parts: not a re-hide */
        const uint32_t keep = case_t0_;
        case_t0_ = 0xFFFFFFFFu;
        layersApply(true);
        case_t0_ = keep;
        lv_obj_invalidate(lv_screen_active());
        return false;
    }
    lv_obj_invalidate(lv_screen_active());
    return true;
}

}  // namespace brew::bench
