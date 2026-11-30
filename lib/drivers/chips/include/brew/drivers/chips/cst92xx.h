/**
 * Hynitron CST92xx capacitive touch (CST9217, CST9220). Portable: talks only to hal::I2cBus, so it
 * builds and tests on host.
 */
#pragma once

#include "brew/drivers/interfaces/input.h"
#include "brew/drivers/interfaces/io.h"

#include <cstdint>

namespace brew::drivers {

/**
 * Hynitron CST92xx touch (Waveshare AMOLED 1.75: CST9217 at 0x5A). 16-bit registers, high byte
 * first. A report is 10 bytes from 0xD000:
 *   [0] id << 4 | status (0x06 = finger down), [1] X[11:4], [2] Y[11:4], [3] X[3:0] << 4 | Y[3:0],
 *   [5] & 0x7F = finger count, [6] = 0xAB when the report is valid.
 * After each read the host writes D0 00 AB (as Hynitron's/SensorLib's driver does).
 * Reset is the board's job (a GPIO).
 *
 * Give it the chip's INT line (`irq`) and it reads only after the chip signals a new report, as
 * Waveshare's example does. Reading every 10 ms regardless made the CST9217 on the AMOLED 1.75
 * lose a finger near the edge of the glass: it reported a lift 80-370 ms into a touch on the
 * dial's ring while the finger was still down, so a drag there stopped almost at once. Read on
 * INT, the same touches held for seconds and tracked at 100 Hz (captures, 2026-11-30).
 */
class Cst92xxTouch final : public hal::Touch {
public:
    struct Config {
        uint8_t  addr = 0x5A;
        uint16_t width = 466, height = 466;   // clamp range
        int16_t  x_offset = 0, y_offset = 0;  // added after swap/mirror
        bool     swap_xy = false, mirror_x = false, mirror_y = false;
    };

    /** While a finger is down and INT stays quiet this many reads (150 ms at the 10 ms poll),
        read anyway, so a lift whose pulse was missed can't leave a finger stuck down. */
    static constexpr int kQuietReads = 15;

    Cst92xxTouch(hal::I2cBus & bus, const Config & cfg, hal::EdgeIn * irq = nullptr)
        : bus_(bus), cfg_(cfg), irq_(irq) {}

    /** True if the chip answers on the bus. */
    bool begin() override;
    /** False (no new sample) on a bus error, and with `irq` when the chip hasn't signalled. A report
     *  without the 0xAB check byte means no finger: the chip answers all 0xFF when idle, and
     *  sometimes after a finger lifts without saying so. */
    bool read(hal::TouchPoint & out) override;

private:
    bool readReport(hal::TouchPoint & out);

    hal::I2cBus & bus_;
    Config cfg_;
    hal::EdgeIn * irq_;
    uint32_t seen_ = 0;   // irq edges already acted on
    int quiet_ = 0;       // reads skipped since the last one while a finger is down
    bool down_ = false;
};

}  // namespace brew::drivers
