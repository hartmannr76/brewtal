/**
 * Portable multi-protocol auto-detecting and hot-swapping TempSensor.
 *
 * Probes a priority-ordered list of candidate sensors sharing a unified physical port
 * (e.g., MAX31865 SPI first, then DS18B20 1-Wire on the shared CS/DATA pin). When the active
 * sensor goes invalid (unplugged or faulted), AutoTempSensor drops it to fail-safe invalid and
 * periodically re-scans so hot-swapping between probe types works without rebooting.
 */
#pragma once

#include "brew/drivers/interfaces/sensor.h"

namespace brew::drivers {

class AutoTempSensor : public hal::TempSensor {
public:
    static constexpr int kMaxCandidates = 4;

    struct Config {
        uint32_t rescan_ms = 2000;           // interval between re-scans when no sensor is active
        uint32_t startup_timeout_ms = 2500;  // drop & re-scan if a detected sensor never yields a valid sample
    };

    AutoTempSensor(hal::TempSensor * const * candidates, int count, Config cfg);

    bool begin() override;
    void update(uint32_t now_ms) override;
    hal::TempReading latest() const override { return reading_; }
    const char * name() const override;
    bool simulated() const override;

    /** Index of the currently active candidate, or -1 if no probe is detected. */
    int activeIndex() const { return active_; }
    /** Increments each time a probe is detected or lost (handy for logging). */
    uint32_t transitions() const { return transitions_; }

private:
    bool scan(uint32_t now_ms);
    void dropActive(uint32_t now_ms);

    hal::TempSensor * candidates_[kMaxCandidates] = {};
    int      count_ = 0;
    Config   cfg_;

    int      active_ = -1;
    bool     seen_valid_ = false;
    bool     scanned_once_ = false;
    uint32_t active_since_ms_ = 0;
    uint32_t last_scan_ms_ = 0;
    uint32_t transitions_ = 0;
    hal::TempReading reading_{};
};

}  // namespace brew::drivers
