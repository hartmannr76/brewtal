/* TeeControlPort unit tests: Settings mailbox, HistoryChunk best-effort ring, State & Command teeing. */
#include "brew/tee_control_port.h"
#include "minitest.h"

#include <cstring>
#include <vector>

using namespace brew;

namespace {

struct RecordingPrimaryPort final : ControlPort {
    SpscRing<Command, 16> cmds;
    State last_state{};
    Settings last_settings{};
    std::vector<HistoryChunk> history;
    int state_count = 0;
    int settings_count = 0;
    bool accept_history = true;
    uint32_t last_service_ms = 0;

    bool pollCommand(Command & out) override { return cmds.pop(out); }
    void publish(const State & s) override
    {
        last_state = s;
        state_count++;
    }
    bool publish(const HistoryChunk & h) override
    {
        if(!accept_history) return false;
        history.push_back(h);
        return true;
    }
    void publish(const Settings & s) override
    {
        last_settings = s;
        settings_count++;
    }
    void service(uint32_t now_ms) override { last_service_ms = now_ms; }
};

}  // namespace

TEST(tee_port_mirrors_settings_to_primary_and_mailbox)
{
    RecordingPrimaryPort primary;
    TeeControlPort tee(primary);

    Settings out{};
    uint32_t seen = 0;
    CHECK(!tee.pollSettings(out, seen));

    Settings st{};
    st.heat_diff_c = 0.35f;
    st.cool_diff_c = 0.50f;
    st.heat_delay_s = 120;
    st.cool_delay_s = 300;
    st.crash_default_c = 1.0f;
    st.profile = Profile::Schedule;
    st.step = 1;
    st.override_on = true;
    st.simulated = true;
    st.nsteps = 2;
    st.steps[0] = { 19.0f, 0, 72 };
    st.steps[1] = { 21.0f, 12, 48 };
    tee.publish(st);

    CHECK_EQ(primary.settings_count, 1);
    CHECK_NEAR(primary.last_settings.cool_diff_c, 0.50, 1e-6);
    CHECK_EQ(primary.last_settings.nsteps, static_cast<uint8_t>(2));

    CHECK(tee.pollSettings(out, seen));
    CHECK_NEAR(out.heat_diff_c, 0.35, 1e-6);
    CHECK_NEAR(out.cool_diff_c, 0.50, 1e-6);
    CHECK_EQ(out.heat_delay_s, static_cast<uint16_t>(120));
    CHECK_EQ(out.cool_delay_s, static_cast<uint16_t>(300));
    CHECK_NEAR(out.crash_default_c, 1.0, 1e-6);
    CHECK(out.profile == Profile::Schedule);
    CHECK_EQ(out.step, static_cast<uint8_t>(1));
    CHECK(out.override_on && out.simulated);
    CHECK_EQ(out.nsteps, static_cast<uint8_t>(2));
    CHECK_NEAR(out.steps[1].temp_c, 21.0, 1e-6);
    CHECK_EQ(out.steps[1].ramp_h, static_cast<uint16_t>(12));
    CHECK_EQ(out.steps[1].hold_h, static_cast<uint16_t>(48));

    /* No change -> returns false until the next publish */
    CHECK(!tee.pollSettings(out, seen));

    /* Overwriting twice before reading delivers the latest snapshot */
    st.cool_delay_s = 420;
    tee.publish(st);
    st.cool_delay_s = 600;
    tee.publish(st);
    CHECK_EQ(primary.settings_count, 3);
    CHECK(tee.pollSettings(out, seen));
    CHECK_EQ(out.cool_delay_s, static_cast<uint16_t>(600));
    CHECK(!tee.pollSettings(out, seen));
}

TEST(tee_port_mirrors_history_best_effort_without_blocking_primary)
{
    RecordingPrimaryPort primary;
    TeeControlPort tee(primary);

    HistoryChunk out{};
    CHECK(!tee.pollHistory(out));

    /* Push 40 chunks without draining secondary: primary gets all 40, secondary keeps first 32 without failing publish */
    for(int i = 0; i < 40; ++i) {
        HistoryChunk h{};
        h.reset = (i == 0);
        h.more = (i < 39);
        h.ms_per_sample = 60000u;
        h.n = 1;
        h.temps_c[0] = 10.0f + static_cast<float>(i);
        CHECK(tee.publish(h));
    }
    CHECK_EQ(primary.history.size(), static_cast<size_t>(40));

    int drained = 0;
    while(tee.pollHistory(out)) {
        CHECK_EQ(out.reset, drained == 0);
        CHECK_NEAR(out.temps_c[0], 10.0 + static_cast<double>(drained), 1e-6);
        drained++;
    }
    CHECK_EQ(drained, 32);
    CHECK(!tee.pollHistory(out));

    /* If primary rejects a chunk (backpressure), publish returns false and does not push a duplicate into secondary */
    primary.accept_history = false;
    HistoryChunk retry{};
    retry.n = 1;
    retry.temps_c[0] = 22.5f;
    CHECK(!tee.publish(retry));
    CHECK(!tee.pollHistory(out));

    /* Once primary accepts again, both primary and secondary receive it once */
    primary.accept_history = true;
    CHECK(tee.publish(retry));
    CHECK(tee.pollHistory(out));
    CHECK_NEAR(out.temps_c[0], 22.5, 1e-6);
    CHECK(!tee.pollHistory(out));
}

TEST(tee_port_state_and_all_commands_across_primary_and_secondary)
{
    RecordingPrimaryPort primary;
    TeeControlPort tee(primary);

    State s{};
    s.temp_c = 18.25f;
    s.temp_valid = true;
    s.setpoint_c[0] = 19.0f;
    s.setpoint_c[1] = 1.5f;
    s.mode = Mode::Ferment;
    s.wanted = Action::Heating;
    s.wait_s = 90;
    s.day = 4;
    s.reset_id = 123;
    std::strcpy(s.batch, "Hazy IPA");
    tee.publish(s);

    State s_out{};
    uint32_t seen = 0;
    CHECK(tee.pollState(s_out, seen));
    CHECK_NEAR(s_out.temp_c, 18.25, 1e-6);
    CHECK_EQ(s_out.wait_s, static_cast<uint16_t>(90));
    CHECK_EQ(s_out.reset_id, static_cast<uint16_t>(123));
    CHECK_EQ(std::string(s_out.batch), std::string("Hazy IPA"));
    CHECK_EQ(primary.state_count, 1);

    /* Secondary commands (e.g. WebRTC) and primary commands (e.g. UART display) both reach Controller */
    primary.cmds.push(Command::setUnits(true));
    CHECK(tee.inject(Command::setMode(Mode::Crash, false)));
    CHECK(tee.inject(Command::setBatch(1795582800u, "Pilsner")));
    CHECK(tee.inject(Command::factoryReset(999)));

    Command c{};
    CHECK(tee.pollCommand(c));
    CHECK(c.kind == Command::Kind::SetMode && c.mode == Mode::Crash && !c.paused);
    CHECK(tee.pollCommand(c));
    CHECK(c.kind == Command::Kind::SetBatch && std::string(c.name) == "Pilsner");
    CHECK(tee.pollCommand(c));
    CHECK(c.kind == Command::Kind::FactoryReset && c.value == 999);
    CHECK(tee.pollCommand(c));
    CHECK(c.kind == Command::Kind::SetUnits && c.celsius);
    CHECK(!tee.pollCommand(c));

    tee.service(4567);
    CHECK_EQ(primary.last_service_ms, 4567u);
}
