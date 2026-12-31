/* TeeControlPort: lock-free ControlPort fan-out for WebRTC / secondary consumers. */
#include "brew/tee_control_port.h"
#include "minitest.h"

using namespace brew;

namespace {

struct StubPrimaryPort final : ControlPort {
    SpscRing<Command, 16> cmds;
    State last_state{};
    int state_count = 0;
    int hist_count = 0;
    int settings_count = 0;
    uint32_t last_service_ms = 0;

    bool pollCommand(Command & out) override { return cmds.pop(out); }
    void publish(const State & s) override { last_state = s; state_count++; }
    bool publish(const HistoryChunk &) override { hist_count++; return true; }
    void publish(const Settings &) override { settings_count++; }
    void service(uint32_t now_ms) override { last_service_ms = now_ms; }
};

}  // namespace

TEST(tee_control_port_forwards_and_snapshots_state)
{
    StubPrimaryPort primary;
    TeeControlPort tee(primary);

    State out{};
    uint32_t seen = 0;
    CHECK(!tee.snapshot(out));
    CHECK(!tee.pollState(out, seen));

    State s{};
    s.temp_c = 19.5f;
    s.temp_valid = true;
    s.setpoint_c[static_cast<int>(Mode::Ferment)] = 18.0f;
    s.action = Action::Cooling;
    tee.publish(s);

    CHECK(primary.state_count == 1);
    CHECK(primary.last_state.temp_c == 19.5f);

    CHECK(tee.snapshot(out));
    CHECK(out.temp_c == 19.5f);
    CHECK(out.action == Action::Cooling);

    CHECK(tee.pollState(out, seen));
    CHECK(out.temp_c == 19.5f);
    CHECK(!tee.pollState(out, seen));   // no new publish yet

    s.temp_c = 19.0f;
    tee.publish(s);
    CHECK(tee.pollState(out, seen));
    CHECK(out.temp_c == 19.0f);

    HistoryChunk h{};
    Settings set{};
    CHECK(tee.publish(h));
    tee.publish(set);
    tee.service(1234);
    CHECK(primary.hist_count == 1);
    CHECK(primary.settings_count == 1);
    CHECK(primary.last_service_ms == 1234);
}

TEST(tee_control_port_injected_commands_take_priority_and_bound_queue)
{
    StubPrimaryPort primary;
    TeeControlPort tee(primary);

    primary.cmds.push(Command::setSetpoint(Mode::Ferment, 20.0f));
    CHECK(tee.inject(Command::setSetpoint(Mode::Ferment, 18.5f)));

    Command c{};
    CHECK(tee.pollCommand(c));
    CHECK(c.kind == Command::Kind::SetSetpoint);
    CHECK(c.setpoint_c == 18.5f);

    CHECK(tee.pollCommand(c));
    CHECK(c.kind == Command::Kind::SetSetpoint);
    CHECK(c.setpoint_c == 20.0f);

    CHECK(!tee.pollCommand(c));

    /* Bounded SPSC ring: 16 pushes succeed, 17th fails cleanly without UB. */
    for(int i = 0; i < 16; ++i) {
        CHECK(tee.inject(Command::setSetpoint(Mode::Ferment, 15.0f + static_cast<float>(i))));
    }
    CHECK(!tee.inject(Command::setSetpoint(Mode::Ferment, 99.0f)));
    for(int i = 0; i < 16; ++i) {
        CHECK(tee.pollCommand(c));
    }
    CHECK(!tee.pollCommand(c));
}
