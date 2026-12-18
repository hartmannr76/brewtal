/**
 * MAX31865 RTD-to-digital converter (PT100 / PT1000 over SPI, Mode 1 or 3).
 *
 * Runs a non-blocking 1-shot state machine inside update(): enables VBIAS only
 * during each conversion (~85 ms) and turns it off between samples to prevent
 * RTD self-heating. Portable: talks only to hal::SpiDevice so host unit tests
 * can exercise the full protocol and Callendar-Van Dusen math.
 */
#pragma once

#include "brew/drivers/interfaces/io.h"
#include "brew/drivers/interfaces/sensor.h"

#include <cstdint>

namespace brew::drivers {

class Max31865 final : public hal::TempSensor {
public:
    enum class Wires : uint8_t { Two = 2, Three = 3, Four = 4 };

    struct Config {
        float    r_ref_ohm = 430.0f;      // 430 ohm (431) for PT100, 4300 ohm (4301) for PT1000
        float    r0_ohm = 100.0f;         // 100 ohm for PT100, 1000 ohm for PT1000
        Wires    wires = Wires::Three;    // 2/3/4-wire RTD configuration
        bool     filter_50hz = false;     // false = 60 Hz notch (US), true = 50 Hz notch
        uint32_t period_ms = 500;         // sample period
        float    offset_c = 0.0f;         // calibration offset
    };

    static constexpr uint32_t kBiasSettleMs = 20;   // datasheet: >= 10 ms for 100 nF RC filter
    static constexpr uint32_t kConv60HzMs   = 65;   // datasheet: 52 ms typ / 55 ms max
    static constexpr uint32_t kConv50HzMs   = 75;   // datasheet: 62.5 ms typ / 66 ms max

    Max31865(hal::SpiDevice & spi, const Config & cfg) : spi_(spi), cfg_(cfg) {}

    bool             begin() override;
    void             update(uint32_t now_ms) override;
    hal::TempReading latest() const override { return reading_; }
    const char *     name() const override { return "MAX31865"; }

    /** Last non-zero MAX31865 fault status register (0x07), or 0 when healthy. */
    uint8_t  lastFault() const { return last_fault_; }
    /** Last 15-bit RTD ADC code (0..32767). */
    uint16_t lastRaw() const { return last_raw_; }
    /** Last measured RTD resistance in ohms. */
    float    lastResistanceOhm() const { return static_cast<float>(last_raw_) * cfg_.r_ref_ohm / 32768.0f; }

    /** Exact IEC 60751 Callendar-Van Dusen conversion (valid above and below 0 C). */
    static float rtdCodeToCelsius(uint16_t raw15, float r_ref_ohm, float r0_ohm);

private:
    enum class State : uint8_t { Idle, BiasSettling, Converting };

    uint8_t baseConfig() const;
    bool    writeReg(uint8_t reg, uint8_t val);
    bool    readReg(uint8_t reg, uint8_t & val);
    bool    readRtd(uint8_t & msb, uint8_t & lsb);
    void    recordError();

    hal::SpiDevice & spi_;
    Config           cfg_;
    hal::TempReading reading_;
    State            state_ = State::Idle;
    bool             started_ = false;
    uint32_t         cycle_start_ms_ = 0;
    uint32_t         state_since_ms_ = 0;
    uint8_t          errors_ = 0;
    uint8_t          last_fault_ = 0;
    uint16_t         last_raw_ = 0;
};

}  // namespace brew::drivers
