#include "brew/drivers/chips/auto_temp_sensor.h"

namespace brew::drivers {

AutoTempSensor::AutoTempSensor(hal::TempSensor * const * candidates, int count, Config cfg)
    : cfg_(cfg)
{
    if(count > kMaxCandidates) count = kMaxCandidates;
    if(count < 0) count = 0;
    for(int i = 0; i < count; i++) {
        if(candidates && candidates[i]) candidates_[count_++] = candidates[i];
    }
}

const char * AutoTempSensor::name() const
{
    return (active_ >= 0 && active_ < count_) ? candidates_[active_]->name() : "none";
}

bool AutoTempSensor::simulated() const
{
    return (active_ >= 0 && active_ < count_) ? candidates_[active_]->simulated() : false;
}

bool AutoTempSensor::scan(uint32_t now_ms)
{
    scanned_once_ = true;
    last_scan_ms_ = now_ms;
    for(int i = 0; i < count_; i++) {
        if(candidates_[i]->begin()) {
            active_ = i;
            seen_valid_ = false;
            active_since_ms_ = now_ms;
            reading_.valid = false;
            transitions_++;
            return true;
        }
    }
    active_ = -1;
    seen_valid_ = false;
    reading_.valid = false;
    return false;
}

void AutoTempSensor::dropActive(uint32_t now_ms)
{
    if(active_ >= 0) transitions_++;
    active_ = -1;
    seen_valid_ = false;
    reading_.valid = false;
    last_scan_ms_ = now_ms;
}

bool AutoTempSensor::begin()
{
    active_ = -1;
    seen_valid_ = false;
    reading_ = {};
    return scan(0);
}

void AutoTempSensor::update(uint32_t now_ms)
{
    if(active_ < 0) {
        if(!scanned_once_ || now_ms - last_scan_ms_ >= cfg_.rescan_ms) {
            if(!scan(now_ms)) return;
        }
        else {
            return;
        }
    }

    hal::TempSensor * s = candidates_[active_];
    s->update(now_ms);
    const hal::TempReading r = s->latest();

    if(r.valid) {
        seen_valid_ = true;
        reading_ = r;
        return;
    }

    if(seen_valid_) {
        /* Previously working sensor went invalid (unplugged or 3+ faults): fail safe and re-scan later. */
        dropActive(now_ms);
        return;
    }

    if(now_ms - active_since_ms_ >= cfg_.startup_timeout_ms) {
        /* Detected via begin() but failed to produce a valid sample (e.g. RTD cable unplugged). */
        dropActive(now_ms);
    }
}

}  // namespace brew::drivers
