#include "brew/drivers/chips/filtered_temp_sensor.h"

namespace brew::drivers {

float FilteredTempSensor::median3(float a, float b, float c)
{
    if(a > b) { const float t = a; a = b; b = t; }
    if(b > c) { const float t = b; b = c; c = t; }
    if(a > b) { const float t = a; a = b; b = t; }
    return b;
}

void FilteredTempSensor::resetFilter()
{
    ring_idx_ = 0;
    ring_count_ = 0;
    seeded_ = false;
    have_raw_ = false;
    last_raw_ms_ = 0;
}

bool FilteredTempSensor::begin()
{
    resetFilter();
    reading_ = {};
    return inner_.begin();
}

void FilteredTempSensor::update(uint32_t now_ms)
{
    inner_.update(now_ms);
    const hal::TempReading r = inner_.latest();
    if(!r.valid) {
        resetFilter();
        reading_.valid = false;
        reading_.at_ms = r.at_ms;
        return;
    }

    if(have_raw_ && r.at_ms == last_raw_ms_) return;
    have_raw_ = true;
    last_raw_ms_ = r.at_ms;

    ring_[ring_idx_] = r.celsius;
    ring_idx_ = static_cast<uint8_t>((ring_idx_ + 1u) % 3u);
    if(ring_count_ < 3u) ring_count_++;

    const float alpha = (cfg_.alpha > 0.0f && cfg_.alpha <= 1.0f) ? cfg_.alpha : 1.0f;
    if(!seeded_) {
        ema_c_ = r.celsius;
        seeded_ = true;
    }
    else {
        const float sample = (cfg_.use_median3 && ring_count_ >= 3u)
                                 ? median3(ring_[0], ring_[1], ring_[2])
                                 : r.celsius;
        ema_c_ += alpha * (sample - ema_c_);
    }

    reading_.celsius = ema_c_;
    reading_.valid = true;
    reading_.at_ms = r.at_ms;
}

}  // namespace brew::drivers
