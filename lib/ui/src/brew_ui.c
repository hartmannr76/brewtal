/**
 * brew_ui.c - the public brew_ui API: owns the model (brew_model.c) and the active layout
 * (brew_layout.h), forwards every call to the model and every change to the layout, and runs
 * the auto-commit timer.
 */
#include "brew_ui.h"
#include "brew_layout.h"
#include "brew_model.h"

#include <string.h>

static struct {
    brew_model_t m;
    lv_obj_t * screen;
    const brew_layout_t * layout;
    lv_timer_t * commit_t;
    lv_timer_t * wifi_t;     /* "Connected" closes itself */
} S;

static void apply(uint32_t ch)
{
    if(ch & BREW_CH_ARM_COMMIT) {
        lv_timer_reset(S.commit_t);
        lv_timer_resume(S.commit_t);
    }
    if(ch & BREW_CH_DISARM_COMMIT) lv_timer_pause(S.commit_t);
    if(ch & BREW_CH_ARM_WIFI_DONE) {
        lv_timer_reset(S.wifi_t);
        lv_timer_resume(S.wifi_t);
    }
    if(ch && S.layout) S.layout->update(&S.m, ch);
}

static void commit_timer_cb(lv_timer_t * t)
{
    LV_UNUSED(t);
    apply(brew_model_commit(&S.m));
}

static void wifi_timer_cb(lv_timer_t * t)
{
    lv_timer_pause(t);   /* one-shot */
    apply(brew_model_wifi_done(&S.m));
}

void brew_ui_create_with_layout(lv_obj_t * screen, const brew_ui_cbs_t * cbs, const brew_layout_t * layout)
{
    brew_model_free(&S.m);   /* a second create (tests, the harness) doesn't leak the old buffer */
    brew_model_init(&S.m, cbs);
    S.screen = screen;
    S.layout = layout ? layout : &brew_layout_round;
    S.commit_t = lv_timer_create(commit_timer_cb, BREW_COMMIT_MS, NULL);
    lv_timer_pause(S.commit_t);
    S.wifi_t = lv_timer_create(wifi_timer_cb, BREW_WIFI_DONE_MS, NULL);
    lv_timer_pause(S.wifi_t);
    S.layout->create(screen, &S.m);
}

void brew_ui_set_layout(const brew_layout_t * layout)
{
    if(!layout) layout = &brew_layout_round;
    if(!S.layout || layout == S.layout) return;
    S.layout->destroy();
    S.layout = layout;
    S.layout->create(S.screen, &S.m);   /* same model: what's shown and being adjusted carries over */
}

const char * brew_ui_layout_name(void) { return S.layout ? S.layout->name : ""; }

void brew_ui_create(lv_obj_t * screen, const brew_ui_cbs_t * cbs)
{
    brew_ui_create_with_layout(screen, cbs, &brew_layout_round);
}

/* ---- controller -> UI ---- */
void brew_ui_set_temp(float f) { apply(brew_model_set_temp(&S.m, f)); }
void brew_ui_set_action(brew_action_t a) { apply(brew_model_set_action(&S.m, a)); }
void brew_ui_set_pending(brew_action_t wanted, int wait_s) { apply(brew_model_set_pending(&S.m, wanted, wait_s)); }
void brew_ui_set_setpoints(float ferment_f, float crash_f) { apply(brew_model_set_setpoints(&S.m, ferment_f, crash_f)); }
void brew_ui_set_mode(brew_mode_t m, bool paused) { apply(brew_model_set_mode(&S.m, m, paused)); }
void brew_ui_set_units(bool celsius) { apply(brew_model_set_units(&S.m, celsius)); }
void brew_ui_set_batch(const char * name, int day) { apply(brew_model_set_batch(&S.m, name, day)); }
void brew_ui_set_demo(bool demo) { apply(brew_model_set_demo(&S.m, demo)); }
void brew_ui_set_no_reading(void) { apply(brew_model_set_no_reading(&S.m)); }
void brew_ui_set_graph_style(brew_graph_style_t style) { apply(brew_model_set_graph_style(&S.m, style)); }
brew_graph_style_t brew_ui_graph_style(void) { return S.m.graph_style; }
void brew_ui_set_history(const float * t, int n, int ms_per_sample)
{
    apply(brew_model_set_history(&S.m, t, n, ms_per_sample));
}
void brew_ui_push_history(float f) { apply(brew_model_push_history(&S.m, f)); }
void brew_ui_set_wifi(const brew_wifi_t * w) { if(w) apply(brew_model_set_wifi(&S.m, w)); }
void brew_ui_set_brewfather(const brew_bf_t * b) { if(b) apply(brew_model_set_brewfather(&S.m, b)); }
void brew_ui_set_schedule(const brew_schedule_t * s) { if(s) apply(brew_model_set_schedule(&S.m, s)); }
void brew_ui_set_tuning(float heat_diff_f, float cool_diff_f, int heat_delay_s, int cool_delay_s, float crash_default_f)
{
    apply(brew_model_set_tuning(&S.m, heat_diff_f, cool_diff_f, heat_delay_s, cool_delay_s, crash_default_f));
}

/* ---- input -> UI ---- */
void brew_ui_encoder(int detents) { apply(brew_model_encoder(&S.m, detents)); }
void brew_ui_press(void) { apply(brew_model_press(&S.m)); }
void brew_ui_touch_target(float frac) { apply(brew_model_touch_target(&S.m, frac)); }
void brew_ui_touch_hold(void) { apply(brew_model_touch_hold(&S.m)); }
void brew_ui_touch_target_done(void) { apply(brew_model_commit(&S.m)); }
void brew_ui_touch_edit(float frac) { apply(brew_model_touch_edit(&S.m, frac)); }
void brew_ui_list_select(int i) { apply(brew_model_list_select(&S.m, i)); }
void brew_ui_list_tap(int i) { apply(brew_model_list_tap(&S.m, i)); }

void brew_ui_status_text(char * buf, size_t n) { brew_model_status_text(&S.m, buf, n); }

bool brew_ui_turns_to(const char * label, int * detents)
{
    if(S.m.view != BREW_VIEW_LIST) return false;
    for(int i = 0; i < brew_model_list_count(&S.m); i++) {
        brew_list_item_t it;
        brew_model_list_item(&S.m, i, &it);
        if(strncmp(it.label, label, strlen(label)) == 0) {
            *detents = i - S.m.list_idx;
            return true;
        }
    }
    return false;
}
