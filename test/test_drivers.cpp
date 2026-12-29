/* Portable chip drivers against fake I2C / SPI buses. */
#include "brew/drivers/chips/auto_temp_sensor.h"
#include "brew/drivers/chips/cst8xx.h"
#include "brew/drivers/chips/cst92xx.h"
#include "brew/drivers/chips/filtered_temp_sensor.h"
#include "brew/drivers/chips/max31865.h"
#include "brew/drivers/chips/mcp23008.h"
#include "brew/drivers/chips/pcf8574.h"
#include "minitest.h"

#include <map>
#include <vector>

using namespace brew;
using namespace brew::drivers;

namespace {

/* Records writes; serves reads from per-address register maps (or a raw byte). */
struct FakeBus final : hal::I2cBus {
    std::map<uint8_t, std::vector<std::vector<uint8_t>>> writes;
    std::map<uint8_t, std::map<uint8_t, std::vector<uint8_t>>> regs;
    std::map<uint8_t, uint8_t> raw;
    std::map<uint8_t, bool> absent;
    bool write(uint8_t a, const uint8_t * d, size_t n) override
    {
        if(absent[a]) return false;
        writes[a].push_back(std::vector<uint8_t>(d, d + n));
        return true;
    }
    bool writeRead(uint8_t a, const uint8_t * w, size_t, uint8_t * r, size_t rn) override
    {
        if(absent[a]) return false;
        const auto & v = regs[a][w[0]];
        for(size_t i = 0; i < rn; i++) r[i] = i < v.size() ? v[i] : 0;
        return true;
    }
    bool read(uint8_t a, uint8_t * r, size_t rn) override
    {
        if(absent[a]) return false;
        for(size_t i = 0; i < rn; i++) r[i] = raw[a];
        return true;
    }
    bool probe(uint8_t a) override { return !absent[a]; }
    void lock() override {}
    void unlock() override {}
};

}  // namespace

TEST(pcf8574_keeps_inputs_high)
{
    FakeBus bus;
    Pcf8574 pcf(bus, 0x21, 1u << 5);
    CHECK(pcf.begin());
    CHECK_EQ(bus.writes[0x21].back()[0], static_cast<uint8_t>(0x20));
    pcf.out(3).write(true);
    CHECK_EQ(bus.writes[0x21].back()[0], static_cast<uint8_t>(0x28));
    pcf.out(3).write(false);
    CHECK_EQ(bus.writes[0x21].back()[0], static_cast<uint8_t>(0x20));
    bus.raw[0x21] = 0x00;          // P5 pulled low (knob pressed)
    CHECK(!pcf.in(5).read());
    bus.absent[0x21] = true;       // glitch: keep the last level
    CHECK(!pcf.in(5).read());
}

TEST(mcp23008_configures_and_recovers)
{
    FakeBus bus;
    bus.absent[0x20] = true;
    Mcp23008 mcp(bus, 0x20, (1u << 4) | (1u << 5));
    CHECK(!mcp.begin());
    mcp.out(4).write(true);        // still missing: remembered, not written
    CHECK(!mcp.configured());
    bus.absent[0x20] = false;
    mcp.out(5).write(false);       // retries: configure with OLAT = want (bit 4 set)
    CHECK(mcp.configured());
    const auto & w = bus.writes[0x20];
    CHECK_EQ(w.size(), static_cast<size_t>(2));
    CHECK(w[0] == (std::vector<uint8_t>{ 0x0A, 0x10 }));   // OLAT first, outputs off/as wanted
    CHECK(w[1] == (std::vector<uint8_t>{ 0x00, 0xCF }));   // IODIR: GP4, GP5 outputs
    mcp.out(5).write(true);
    CHECK(bus.writes[0x20].back() == (std::vector<uint8_t>{ 0x0A, 0x30 }));
    const size_t n = bus.writes[0x20].size();
    mcp.out(5).write(true);        // unchanged: no bus traffic
    CHECK_EQ(bus.writes[0x20].size(), n);
}

TEST(cst8xx_reads_and_transforms)
{
    FakeBus bus;
    bus.regs[0x15][0xAA] = { 0x11 };
    bus.regs[0x15][0x02] = { 1 };
    bus.regs[0x15][0x03] = { 0x81, 0x2C, 0x00, 0x0A, 0, 0 };   // x = 0x12C = 300, y = 10
    Cst8xxTouch::Config cfg;
    cfg.y_offset = -20;
    Cst8xxTouch t(bus, cfg);
    CHECK(t.begin());
    hal::TouchPoint p;
    CHECK(t.read(p));
    CHECK(p.pressed);
    CHECK_EQ(p.x, static_cast<int16_t>(300));
    CHECK_EQ(p.y, static_cast<int16_t>(0));   // 10 - 20 clamped
    bus.regs[0x15][0x02] = { 0 };
    CHECK(t.read(p));
    CHECK(!p.pressed);
}

namespace {
/* CST92xx: one 10-byte report at 16-bit register 0xD000; records what was written. */
struct Cst92Bus final : hal::I2cBus {
    std::vector<uint8_t> report = std::vector<uint8_t>(10, 0);
    std::vector<std::vector<uint8_t>> writes;
    std::vector<uint8_t> lastReg;
    bool fail = false;
    bool write(uint8_t, const uint8_t * d, size_t n) override
    {
        writes.push_back(std::vector<uint8_t>(d, d + n));
        return !fail;
    }
    bool writeRead(uint8_t a, const uint8_t * w, size_t wn, uint8_t * r, size_t rn) override
    {
        if(fail || a != 0x5A) return false;
        lastReg.assign(w, w + wn);
        for(size_t i = 0; i < rn; i++) r[i] = i < report.size() ? report[i] : 0;
        return true;
    }
    bool read(uint8_t, uint8_t *, size_t) override { return false; }
    bool probe(uint8_t a) override { return !fail && a == 0x5A; }
    void lock() override {}
    void unlock() override {}
};
}  // namespace

TEST(cst92xx_reads_acks_and_transforms)
{
    Cst92Bus bus;
    Cst92xxTouch::Config cfg;
    cfg.mirror_x = true;
    cfg.mirror_y = true;
    Cst92xxTouch t(bus, cfg);
    CHECK(t.begin());

    /* finger down at x = 0x12C (300), y = 0x0A5 (165) */
    bus.report = { 0x06, 0x12, 0x0A, 0xC5, 0x00, 0x01, 0xAB, 0, 0, 0 };
    hal::TouchPoint p;
    CHECK(t.read(p));
    CHECK(bus.lastReg == (std::vector<uint8_t>{ 0xD0, 0x00 }));
    CHECK(bus.writes.back() == (std::vector<uint8_t>{ 0xD0, 0x00, 0xAB }));
    CHECK(p.pressed);
    CHECK_EQ(p.x, static_cast<int16_t>(466 - 1 - 300));
    CHECK_EQ(p.y, static_cast<int16_t>(466 - 1 - 165));

    /* no check byte (the chip answers all 0xFF when it has nothing, also when a finger lifts
     * without a "lifted" report): no finger */
    bus.report = std::vector<uint8_t>(10, 0xFF);
    CHECK(t.read(p));
    CHECK(!p.pressed);

    /* lifted: count 0, or a status other than "down" */
    bus.report = { 0x00, 0, 0, 0, 0, 0x00, 0xAB, 0, 0, 0 };
    CHECK(t.read(p));
    CHECK(!p.pressed);
    bus.report = { 0x07, 0x12, 0x0A, 0xC5, 0, 0x01, 0xAB, 0, 0, 0 };
    CHECK(t.read(p));
    CHECK(!p.pressed);

    bus.fail = true;
    CHECK(!t.read(p));
    CHECK(!t.begin());
}

namespace {
struct Edges final : hal::EdgeIn {
    uint32_t n = 0;
    uint32_t edges() override { return n; }
};
}  // namespace

TEST(cst92xx_reads_only_when_int_signals)
{
    Cst92Bus bus;
    Edges irq;
    Cst92xxTouch t(bus, Cst92xxTouch::Config{}, &irq);
    CHECK(t.begin());
    hal::TouchPoint p;

    /* quiet line: no bus traffic at all, and "no new sample" */
    bus.report = { 0x06, 0x12, 0x0A, 0xC5, 0x00, 0x01, 0xAB, 0, 0, 0 };
    for(int i = 0; i < 50; i++) CHECK(!t.read(p));
    CHECK(bus.writes.empty() && bus.lastReg.empty());

    /* the chip signals: one read (and ack) */
    irq.n++;
    CHECK(t.read(p));
    CHECK(p.pressed);
    CHECK_EQ(bus.writes.size(), static_cast<size_t>(1));
    CHECK(!t.read(p));   // nothing new since

    /* finger down and INT silent for kQuietReads reads: read anyway (a missed lift can't stick) */
    bus.report = { 0x00, 0, 0, 0, 0, 0x00, 0xAB, 0, 0, 0 };
    for(int i = 2; i < Cst92xxTouch::kQuietReads; i++) CHECK(!t.read(p));   // the read above was quiet #1
    CHECK(t.read(p));
    CHECK(!p.pressed);
    CHECK_EQ(bus.writes.size(), static_cast<size_t>(2));

    /* lifted: no more fallback reads while the line stays quiet */
    for(int i = 0; i < 3 * Cst92xxTouch::kQuietReads; i++) CHECK(!t.read(p));
    CHECK_EQ(bus.writes.size(), static_cast<size_t>(2));
}

namespace {

/* Simulates a MAX31865 register bank over hal::SpiDevice. */
struct FakeMax31865Spi final : hal::SpiDevice {
    uint8_t cfg = 0;
    uint16_t raw15 = 0;
    bool rtd_fault_bit = false;
    uint8_t fault_reg = 0;
    bool stuck_low = false;
    bool stuck_high = false;
    bool fail_io = false;
    std::vector<uint8_t> cfg_writes;

    static uint16_t codeForOhm(float ohm, float r_ref = 430.0f)
    {
        return static_cast<uint16_t>(std::lround((ohm / r_ref) * 32768.0f));
    }

    bool begin() override { return !fail_io; }

    bool transfer(const uint8_t * tx, uint8_t * rx, size_t n) override
    {
        if(fail_io || !tx || n == 0) return false;
        const uint8_t reg = tx[0];
        if(reg == 0x80 && n >= 2) {
            cfg_writes.push_back(tx[1]);
            // Fault-clear (bit 1) and 1-shot (bit 5) are auto-clearing in hardware.
            if(tx[1] & 0x02u) fault_reg = 0;
            cfg = static_cast<uint8_t>(tx[1] & static_cast<uint8_t>(~(0x20u | 0x02u)));
        }
        if(!rx) return true;
        rx[0] = 0x00;
        for(size_t i = 1; i < n; i++) {
            if(stuck_low) { rx[i] = 0x00; continue; }
            if(stuck_high) { rx[i] = 0xFF; continue; }
            const uint8_t addr = static_cast<uint8_t>((reg & 0x7Fu) + (i - 1));
            switch(addr) {
                case 0x00: rx[i] = cfg; break;
                case 0x01: rx[i] = static_cast<uint8_t>((raw15 >> 7) & 0xFFu); break;
                case 0x02: rx[i] = static_cast<uint8_t>(((raw15 << 1) & 0xFEu) | (rtd_fault_bit ? 1u : 0u)); break;
                case 0x07: rx[i] = fault_reg; break;
                default:   rx[i] = 0x00; break;
            }
        }
        return true;
    }
};

}  // namespace

TEST(max31865_callendar_van_dusen_accuracy)
{
    /* IEC 60751 PT100 table with R_ref = 430 ohm (quantization step ~0.03 C). */
    auto code = [](float ohm) { return FakeMax31865Spi::codeForOhm(ohm, 430.0f); };
    CHECK_NEAR(Max31865::rtdCodeToCelsius(code(100.000f), 430.0f, 100.0f),   0.00f, 0.05);
    CHECK_NEAR(Max31865::rtdCodeToCelsius(code(107.794f), 430.0f, 100.0f),  20.00f, 0.05);
    CHECK_NEAR(Max31865::rtdCodeToCelsius(code(138.506f), 430.0f, 100.0f), 100.00f, 0.05);
    CHECK_NEAR(Max31865::rtdCodeToCelsius(code( 96.086f), 430.0f, 100.0f), -10.00f, 0.05);
    CHECK_NEAR(Max31865::rtdCodeToCelsius(code( 80.306f), 430.0f, 100.0f), -50.00f, 0.05);
}

TEST(max31865_begin_detects_disconnected_spi)
{
    FakeMax31865Spi spi;
    Max31865 probe(spi, Max31865::Config{});

    spi.stuck_low = true;
    CHECK(!probe.begin());

    spi.stuck_low = false;
    spi.stuck_high = true;
    CHECK(!probe.begin());

    spi.stuck_high = false;
    CHECK(probe.begin());
    /* VBIAS must be left OFF after begin() to avoid RTD self-heating. */
    CHECK_EQ(static_cast<uint8_t>(spi.cfg & 0x80u), static_cast<uint8_t>(0x00));
    /* 3-wire bit (0x10) set by default. */
    CHECK_EQ(static_cast<uint8_t>(spi.cfg & 0x10u), static_cast<uint8_t>(0x10));
}

TEST(max31865_samples_and_handles_faults)
{
    FakeMax31865Spi spi;
    spi.raw15 = FakeMax31865Spi::codeForOhm(107.794f, 430.0f);   // 20.00 C
    Max31865::Config cfg;
    cfg.wires = Max31865::Wires::Three;
    cfg.period_ms = 500;
    cfg.offset_c = 0.25f;
    Max31865 probe(spi, cfg);
    CHECK(probe.begin());
    spi.cfg_writes.clear();

    /* t = 100: Idle -> BiasSettling (VBIAS + 3-wire = 0x90) */
    probe.update(100);
    CHECK(!probe.latest().valid);
    CHECK_EQ(spi.cfg_writes.back(), static_cast<uint8_t>(0x90));

    /* t = 115: still settling (< 20 ms) */
    probe.update(115);
    CHECK_EQ(spi.cfg_writes.size(), static_cast<size_t>(1));

    /* t = 120: BiasSettling -> Converting (VBIAS + 1-shot + 3-wire = 0xB0) */
    probe.update(120);
    CHECK_EQ(spi.cfg_writes.back(), static_cast<uint8_t>(0xB0));

    /* t = 180: still converting (< 65 ms) */
    probe.update(180);
    CHECK(!probe.latest().valid);

    /* t = 185: Converting -> Idle, reads RTD, turns VBIAS off (0x10) */
    probe.update(185);
    CHECK(probe.latest().valid);
    CHECK_NEAR(probe.latest().celsius, 20.25f, 0.05);   // 20.00 C + 0.25 C offset
    CHECK_EQ(probe.latest().at_ms, static_cast<uint32_t>(185));
    CHECK_EQ(probe.lastFault(), static_cast<uint8_t>(0));
    CHECK_EQ(spi.cfg_writes.back(), static_cast<uint8_t>(0x10));

    /* Three consecutive hardware faults invalidate the reading and clear the chip fault latch. */
    auto runCycle = [&](uint32_t t0) {
        probe.update(t0);
        probe.update(t0 + Max31865::kBiasSettleMs);
        probe.update(t0 + Max31865::kBiasSettleMs + Max31865::kConv60HzMs);
    };

    spi.rtd_fault_bit = true;
    spi.fault_reg = 0x80;   // RTD high threshold / open probe
    runCycle(600);
    CHECK(probe.latest().valid);          // 1st error: hold last good reading
    CHECK_EQ(probe.lastFault(), static_cast<uint8_t>(0x80));
    CHECK_EQ(spi.fault_reg, static_cast<uint8_t>(0));   // cleared by driver

    spi.fault_reg = 0x80;
    runCycle(1100);
    CHECK(probe.latest().valid);          // 2nd error: still tolerated

    spi.fault_reg = 0x80;
    runCycle(1600);
    CHECK(!probe.latest().valid);         // 3rd error: fail-safe invalid

    /* Recovery once the probe is plugged back in */
    spi.rtd_fault_bit = false;
    spi.raw15 = FakeMax31865Spi::codeForOhm(100.000f, 430.0f);   // 0.00 C
    runCycle(2100);
    CHECK(probe.latest().valid);
    CHECK_NEAR(probe.latest().celsius, 0.25f, 0.05);
    CHECK_EQ(probe.lastFault(), static_cast<uint8_t>(0));

    /* Disconnected/open MISO returning 0x7FFF also invalidates after 3 samples. */
    spi.raw15 = 0x7FFF;
    runCycle(2600);
    runCycle(3100);
    runCycle(3600);
    CHECK(!probe.latest().valid);
}

namespace {

struct FakeTempSensor final : hal::TempSensor {
    hal::TempReading r{};
    bool begin() override { return true; }
    void update(uint32_t) override {}
    hal::TempReading latest() const override { return r; }
    const char * name() const override { return "FakeTemp"; }
};

}  // namespace

TEST(filtered_temp_sensor_seeds_and_ignores_stale_timestamps)
{
    FakeTempSensor raw;
    FilteredTempSensor filt(raw, { 0.20f, true });
    CHECK(filt.begin());
    CHECK(!filt.latest().valid);

    /* First valid reading seeds immediately (no ramp-up from 0 C). */
    raw.r = { 18.0f, true, 500 };
    filt.update(500);
    CHECK(filt.latest().valid);
    CHECK_NEAR(filt.latest().celsius, 18.0f, 1e-5);

    /* Calling update() repeatedly with the same timestamp must not over-advance the EMA. */
    raw.r = { 19.0f, true, 1000 };
    filt.update(1000);
    const float after_one = filt.latest().celsius;
    CHECK_NEAR(after_one, 18.2f, 1e-4);   // 18.0 + 0.2 * (19.0 - 18.0)
    for(int i = 0; i < 20; i++) filt.update(1020 + static_cast<uint32_t>(i * 20));
    CHECK_NEAR(filt.latest().celsius, after_one, 1e-6);
}

TEST(filtered_temp_sensor_median3_rejects_spike_and_ema_smooths_jitter)
{
    FakeTempSensor raw;
    FilteredTempSensor filt(raw, { 0.20f, true });
    filt.begin();

    /* Warm up with 2 steady samples at 18.0 C, then inject a huge +15 C single-sample EMI spike. */
    raw.r = { 18.0f, true, 500 };  filt.update(500);
    raw.r = { 18.0f, true, 1000 }; filt.update(1000);
    raw.r = { 33.0f, true, 1500 }; filt.update(1500);   // median(18, 18, 33) = 18!
    CHECK_NEAR(filt.latest().celsius, 18.0f, 1e-5);
    raw.r = { 18.0f, true, 2000 }; filt.update(2000);   // median(18, 33, 18) = 18!
    CHECK_NEAR(filt.latest().celsius, 18.0f, 1e-5);

    /* Alternating 1-LSB (+/-0.02 C) flicker around 18.0 C is heavily attenuated at steady state. */
    float min_c = 100.0f, max_c = -100.0f;
    for(int i = 0; i < 30; i++) {
        const float c = (i % 2 == 0) ? 17.98f : 18.02f;
        raw.r = { c, true, 3000u + static_cast<uint32_t>(i * 500) };
        filt.update(raw.r.at_ms);
        if(i >= 10) {
            if(filt.latest().celsius < min_c) min_c = filt.latest().celsius;
            if(filt.latest().celsius > max_c) max_c = filt.latest().celsius;
        }
    }
    CHECK((max_c - min_c) < 0.010f);
}

TEST(filtered_temp_sensor_propagates_invalid_and_reseeds_on_recovery)
{
    FakeTempSensor raw;
    FilteredTempSensor filt(raw, { 0.20f, true });
    filt.begin();

    raw.r = { 18.0f, true, 500 };
    filt.update(500);
    CHECK(filt.latest().valid);

    raw.r = { 0.0f, false, 1000 };
    filt.update(1000);
    CHECK(!filt.latest().valid);

    /* Recovery seeds immediately to the new temperature instead of dragging from old state. */
    raw.r = { 22.5f, true, 1500 };
    filt.update(1500);
    CHECK(filt.latest().valid);
    CHECK_NEAR(filt.latest().celsius, 22.5f, 1e-5);
}

namespace {

struct MockHotSwapSensor final : hal::TempSensor {
    const char * label;
    bool present = false;
    bool produce_valid = true;
    float temp_c = 20.0f;
    int begin_calls = 0;
    hal::TempReading r{};

    explicit MockHotSwapSensor(const char * n) : label(n) {}

    bool begin() override
    {
        begin_calls++;
        r.valid = false;
        return present;
    }
    void update(uint32_t now_ms) override
    {
        if(present && produce_valid) {
            r = { temp_c, true, now_ms };
        }
        else {
            r.valid = false;
        }
    }
    hal::TempReading latest() const override { return r; }
    const char * name() const override { return label; }
};

}  // namespace

TEST(auto_temp_sensor_detects_and_hotswaps_between_max31865_and_ds18b20)
{
    MockHotSwapSensor rtd("MAX31865");
    MockHotSwapSensor ow("DS18B20");
    hal::TempSensor * list[] = { &rtd, &ow };
    AutoTempSensor auto_s(list, 2, { 2000, 2500 });

    /* Start with nothing plugged in -> fail-safe invalid, activeIndex == -1. */
    CHECK(!auto_s.begin());
    CHECK_EQ(auto_s.activeIndex(), -1);
    CHECK(!auto_s.latest().valid);

    /* Plug in MAX31865 at t=1500 (< rescan_ms): still waiting. */
    rtd.present = true;
    rtd.temp_c = 18.5f;
    auto_s.update(1500);
    CHECK_EQ(auto_s.activeIndex(), -1);

    /* At t=2000: rescan detects MAX31865 and immediately collects reading. */
    auto_s.update(2000);
    CHECK_EQ(auto_s.activeIndex(), 0);
    CHECK(auto_s.latest().valid);
    CHECK_NEAR(auto_s.latest().celsius, 18.5f, 1e-5);

    /* Hot-unplug MAX31865 at t=2500 -> immediately drops to fail-safe invalid. */
    rtd.present = false;
    auto_s.update(2500);
    CHECK_EQ(auto_s.activeIndex(), -1);
    CHECK(!auto_s.latest().valid);

    /* Plug DS18B20 into the shared CS/DATA pin; next rescan (t=4500) picks it up. */
    ow.present = true;
    ow.temp_c = 21.25f;
    auto_s.update(4500);
    CHECK_EQ(auto_s.activeIndex(), 1);
    CHECK(auto_s.latest().valid);
    CHECK_NEAR(auto_s.latest().celsius, 21.25f, 1e-5);

    /* Swap back to MAX31865: unplug DS18B20 at t=5000, plug MAX31865, rescan at t=7000. */
    ow.present = false;
    auto_s.update(5000);
    CHECK_EQ(auto_s.activeIndex(), -1);
    rtd.present = true;
    rtd.temp_c = 19.0f;
    auto_s.update(7000);
    CHECK_EQ(auto_s.activeIndex(), 0);
    CHECK(auto_s.latest().valid);
    CHECK_NEAR(auto_s.latest().celsius, 19.0f, 1e-5);
}

TEST(auto_temp_sensor_times_out_if_detected_sensor_never_produces_valid_reading)
{
    MockHotSwapSensor rtd("MAX31865");
    MockHotSwapSensor ow("DS18B20");
    rtd.present = true;
    rtd.produce_valid = false;   // e.g. MAX31865 breakout plugged in, PT100 probe cable open
    hal::TempSensor * list[] = { &rtd, &ow };
    AutoTempSensor auto_s(list, 2, { 2000, 2500 });

    CHECK(auto_s.begin());
    CHECK_EQ(auto_s.activeIndex(), 0);
    auto_s.update(1000);
    CHECK_EQ(auto_s.activeIndex(), 0);
    CHECK(!auto_s.latest().valid);

    /* After startup_timeout_ms (2500 ms), drops active so periodic re-scans can pick up another probe. */
    auto_s.update(2500);
    CHECK_EQ(auto_s.activeIndex(), -1);
    CHECK(!auto_s.latest().valid);
}
