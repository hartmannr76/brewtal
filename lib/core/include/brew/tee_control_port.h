/**
 * ControlPort wrapper that forwards everything to a primary port (e.g. a UART display link)
 * while exposing lock-free State, Settings, HistoryChunk, and Command injection channels to a
 * secondary consumer (e.g. a WebRTC phone bridge) running on another task.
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

    bool publish(const HistoryChunk & h) override
    {
        const bool ok = primary_.publish(h);
        /* Mirror best-effort to secondary consumer without ever blocking or failing primary_.
         * Only push when primary_ accepted the chunk so Controller::pumpSync() retries do not
         * duplicate chunks in the secondary ring. */
        if(ok) (void)history_.push(h);
        return ok;
    }

    void publish(const Settings & s) override
    {
        primary_.publish(s);
        settings_.write(s);
    }

    void service(uint32_t now_ms) override { primary_.service(now_ms); }

    /* Secondary consumer task (single reader / single injector) */
    bool snapshot(State & out) const
    {
        uint32_t seen = 0;
        return state_.readIfNew(out, seen);
    }

    bool pollState(State & out, uint32_t & seen) const { return state_.readIfNew(out, seen); }
    bool pollSettings(Settings & out, uint32_t & seen) const { return settings_.readIfNew(out, seen); }
    bool pollHistory(HistoryChunk & out) { return history_.pop(out); }
    bool inject(const Command & c) { return cmds_.push(c); }

private:
    ControlPort & primary_;
    Mailbox<State> state_;
    Mailbox<Settings> settings_;
    SpscRing<HistoryChunk, 32> history_;
    SpscRing<Command, 16> cmds_;
};

}  // namespace brew
