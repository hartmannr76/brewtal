/**
 * GPIO pins as hal::DigitalOut / DigitalIn. ESP-IDF APIs only (no Arduino).
 */
#pragma once

#include "brew/drivers/interfaces/io.h"

#include <cstddef>
#include <cstdint>

namespace brew::drivers {

class EspGpioOut final : public hal::DigitalOut {
public:
    explicit EspGpioOut(int pin, bool initial = false) : pin_(pin), initial_(initial) {}
    bool begin();
    void write(bool high) override;

private:
    int pin_;
    bool initial_;
};

class EspGpioIn final : public hal::DigitalIn {
public:
    explicit EspGpioIn(int pin, bool pullup = true) : pin_(pin), pullup_(pullup) {}
    bool begin();
    bool read() override;

private:
    int pin_;
    bool pullup_;
};

/** Counts falling edges on a pin (an interrupt), e.g. a touch chip's INT line. */
class EspGpioEdge final : public hal::EdgeIn {
public:
    explicit EspGpioEdge(int pin, bool pullup = true) : pin_(pin), pullup_(pullup) {}
    bool begin();
    uint32_t edges() override { return count_; }

private:
    static void isr(void * self);
    int pin_;
    bool pullup_;
    volatile uint32_t count_ = 0;
};

}  // namespace brew::drivers
