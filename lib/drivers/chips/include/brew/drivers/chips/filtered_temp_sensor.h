/**
 * Portable median-of-3 + exponential moving average (EMA) decorator for any hal::TempSensor.
 *
 * Smooths 1-LSB ADC quantization flicker and rejects single-sample EMI spikes (e.g. relay clicks)
 * without slowing startup or masking fail-safe sensor invalidation. Only ingests a sample when
 * the wrapped sensor produces a new timestamp (`at_ms`), so frequent Controller::tick() polls
 * don't over-advance the EMA.
 */
#pragma once

#include "brew/drivers/interfaces/sensor.h"

namespace brew::drivers {

class FilteredTempSensor : public hal::TempSensor {
public:
    struct Config {
        float alpha = 0.20f;         // EMA weight per new sample (0 < alpha <= 1; 0.20 @ 500 ms ≈ 2.5 s tau)
        bool  use_median3 = true;    // 3-sample median spike rejection before EMA
    };

    FilteredTempSensor(hal::TempSensor & inner, Config cfg) : inner_(inner), cfg_(cfg) {}

    bool begin() override;
    void update(uint32_t now_ms) override;
    hal::TempReading latest() const override { return reading_; }
    const char * name() const override { return inner_.name(); }
    bool simulated() const override { return inner_.simulated(); }

    /** Raw (unfiltered) reading from the wrapped sensor, useful for bench diagnostics. */
    hal::TempReading rawLatest() const { return inner_.latest(); }

private:
    static float median3(float a, float b, float c);
    void resetFilter();

    hal::TempSensor & inner_;
    Config cfg_;

    hal::TempReading reading_{};
    float    ring_[3] = { 0.0f, 0.0f, 0.0f };
    uint8_t  ring_idx_ = 0;
    uint8_t  ring_count_ = 0;
    float    ema_c_ = 0.0f;
    bool     seeded_ = false;
    bool     have_raw_ = false;
    uint32_t last_raw_ms_ = 0;
};

}  // namespace brew::drivers
