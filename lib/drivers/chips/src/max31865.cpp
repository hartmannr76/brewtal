/* MAX31865 RTD-to-digital converter (datasheet rev 19-6468). */
#include "brew/drivers/chips/max31865.h"

#include <cmath>

namespace brew::drivers {

namespace {

constexpr uint8_t kRegConfigRead  = 0x00;
constexpr uint8_t kRegConfigWrite = 0x80;
constexpr uint8_t kRegRtdMsb      = 0x01;
constexpr uint8_t kRegFaultStatus = 0x07;

constexpr uint8_t kCfgVbias      = 0x80;
constexpr uint8_t kCfg1Shot      = 0x20;
constexpr uint8_t kCfg3Wire      = 0x10;
constexpr uint8_t kCfgFaultClear = 0x02;
constexpr uint8_t kCfg50Hz       = 0x01;

// IEC 60751 Platinum RTD Callendar-Van Dusen coefficients (alpha = 0.00385)
constexpr float kRtdA = 3.9083e-3f;
constexpr float kRtdB = -5.775e-7f;
constexpr float kRtdC = -4.183e-12f;

constexpr float kMinValidC = -200.0f;
constexpr float kMaxValidC = 850.0f;

}  // namespace

uint8_t Max31865::baseConfig() const
{
    uint8_t c = 0;
    if(cfg_.wires == Wires::Three) c |= kCfg3Wire;
    if(cfg_.filter_50hz) c |= kCfg50Hz;
    return c;
}

bool Max31865::writeReg(uint8_t reg, uint8_t val)
{
    const uint8_t tx[2] = { reg, val };
    return spi_.transfer(tx, nullptr, sizeof(tx));
}

bool Max31865::readReg(uint8_t reg, uint8_t & val)
{
    const uint8_t tx[2] = { reg, 0x00 };
    uint8_t rx[2] = {};
    if(!spi_.transfer(tx, rx, sizeof(tx))) return false;
    val = rx[1];
    return true;
}

bool Max31865::readRtd(uint8_t & msb, uint8_t & lsb)
{
    const uint8_t tx[3] = { kRegRtdMsb, 0x00, 0x00 };
    uint8_t rx[3] = {};
    if(!spi_.transfer(tx, rx, sizeof(tx))) return false;
    msb = rx[1];
    lsb = rx[2];
    return true;
}

void Max31865::recordError()
{
    if(++errors_ >= 3) reading_.valid = false;
}

float Max31865::rtdCodeToCelsius(uint16_t raw15, float r_ref_ohm, float r0_ohm)
{
    if(r0_ohm <= 0.0f || r_ref_ohm <= 0.0f) return NAN;
    const float r = (static_cast<float>(raw15) / 32768.0f) * r_ref_ohm;
    const float ratio = r / r0_ohm;

    // Exact quadratic solution for T >= 0 C (and accurate starting guess for T < 0 C).
    const float disc = kRtdA * kRtdA - 4.0f * kRtdB * (1.0f - ratio);
    if(disc < 0.0f) return NAN;
    float t = (-kRtdA + std::sqrt(disc)) / (2.0f * kRtdB);
    if(t >= 0.0f) return t;

    // Below 0 C, IEC 60751 adds C * (t - 100) * t^3. Three Newton-Raphson iterations
    // converge to < 0.0001 C across [-200 C, 0 C].
    for(int i = 0; i < 3; i++) {
        const float t2 = t * t;
        const float t3 = t2 * t;
        const float f  = 1.0f + kRtdA * t + kRtdB * t2 + kRtdC * (t - 100.0f) * t3 - ratio;
        const float df = kRtdA + 2.0f * kRtdB * t + kRtdC * (4.0f * t3 - 300.0f * t2);
        if(df == 0.0f) break;
        t -= f / df;
    }
    return t;
}

bool Max31865::begin()
{
    if(!spi_.begin()) return false;

    const uint8_t base = baseConfig();
    // Clear any latched power-on fault first (datasheet: don't combine Fault Clear with 1-Shot).
    if(!writeReg(kRegConfigWrite, static_cast<uint8_t>(base | kCfgFaultClear))) return false;

    // Verify SPI link by setting VBIAS (bit 7 = 1), reading back Config, then turning VBIAS off.
    // Checking with VBIAS=1 catches both MISO stuck low (0x00) and MISO stuck high (0xFF).
    const uint8_t probe_val = static_cast<uint8_t>(base | kCfgVbias);
    if(!writeReg(kRegConfigWrite, probe_val)) return false;
    uint8_t readback = 0;
    const bool read_ok = readReg(kRegConfigRead, readback);
    writeReg(kRegConfigWrite, base);
    if(!read_ok || readback != probe_val) return false;

    state_ = State::Idle;
    started_ = false;
    errors_ = 0;
    last_fault_ = 0;
    reading_.valid = false;
    return true;
}

void Max31865::update(uint32_t now_ms)
{
    switch(state_) {
        case State::Idle:
            if(started_ && now_ms - cycle_start_ms_ < cfg_.period_ms) return;
            started_ = true;
            cycle_start_ms_ = now_ms;
            if(!writeReg(kRegConfigWrite, static_cast<uint8_t>(baseConfig() | kCfgVbias))) {
                recordError();
                return;
            }
            state_since_ms_ = now_ms;
            state_ = State::BiasSettling;
            return;

        case State::BiasSettling:
            if(now_ms - state_since_ms_ < kBiasSettleMs) return;
            if(!writeReg(kRegConfigWrite, static_cast<uint8_t>(baseConfig() | kCfgVbias | kCfg1Shot))) {
                writeReg(kRegConfigWrite, baseConfig());
                state_ = State::Idle;
                recordError();
                return;
            }
            state_since_ms_ = now_ms;
            state_ = State::Converting;
            return;

        case State::Converting: {
            const uint32_t conv_ms = cfg_.filter_50hz ? kConv50HzMs : kConv60HzMs;
            if(now_ms - state_since_ms_ < conv_ms) return;
            state_ = State::Idle;

            uint8_t msb = 0;
            uint8_t lsb = 0;
            const bool ok = readRtd(msb, lsb);
            // Turn VBIAS off immediately after reading to prevent RTD self-heating.
            writeReg(kRegConfigWrite, baseConfig());
            if(!ok) {
                recordError();
                return;
            }

            if(lsb & 0x01u) {
                uint8_t fault = 0;
                if(readReg(kRegFaultStatus, fault)) last_fault_ = fault ? fault : 0xFF;
                else last_fault_ = 0xFF;
                writeReg(kRegConfigWrite, static_cast<uint8_t>(baseConfig() | kCfgFaultClear));
                recordError();
                return;
            }

            const uint16_t raw15 = static_cast<uint16_t>((static_cast<uint16_t>(msb) << 7) | (lsb >> 1));
            last_raw_ = raw15;
            if(raw15 == 0 || raw15 == 0x7FFFu) {
                last_fault_ = (raw15 == 0) ? 0x40 : 0x80;   // low / high rail: shorted or open probe/MISO
                recordError();
                return;
            }

            const float temp_c = rtdCodeToCelsius(raw15, cfg_.r_ref_ohm, cfg_.r0_ohm);
            if(!std::isfinite(temp_c) || temp_c < kMinValidC || temp_c > kMaxValidC) {
                recordError();
                return;
            }

            errors_ = 0;
            last_fault_ = 0;
            reading_.celsius = temp_c + cfg_.offset_c;
            reading_.valid = true;
            reading_.at_ms = now_ms;
            return;
        }
    }
}

}  // namespace brew::drivers
