/**
 * ControlPort wrapper that forwards everything to a primary port (e.g. a UART display link)
 * while exposing a lock-free State snapshot and Command injection queue to a secondary consumer
 * (e.g. a WebRTC phone bridge) running on another task.
 *
 * Portable and lock-free (uses Mailbox and SpscRing from local_bus.h; no RTOS headers).
 */
#pragma once

#include "brew/local_bus.h"
#include "brew/ports.h"

namespace brew {

class TeeControlPort final : public ControlPort {
public:
    explicit TeeControlPort(ControlPort & primary) : primary_(primary) {}

    /* Controller task */
    bool pollCommand(Command & out) override
    {
        if(cmds_.pop(out)) return true;
        return primary_.pollCommand(out);
    }

    void publish(const State & s) override
    {
        primary_.publish(s);
        state_.write(s);
    }

    bool publish(const HistoryChunk & h) override { return primary_.publish(h); }
    void publish(const Settings & s) override { primary_.publish(s); }
    void service(uint32_t now_ms) override { primary_.service(now_ms); }

    /* Secondary consumer task (single reader / single injector) */
    bool snapshot(State & out) const
    {
        uint32_t seen = 0;
        return state_.readIfNew(out, seen);
    }

    bool pollState(State & out, uint32_t & seen) const { return state_.readIfNew(out, seen); }
    bool inject(const Command & c) { return cmds_.push(c); }

private:
    ControlPort & primary_;
    Mailbox<State> state_;
    SpscRing<Command, 16> cmds_;
};

}  // namespace brew
