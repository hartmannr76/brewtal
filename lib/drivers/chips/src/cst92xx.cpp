#include "brew/drivers/chips/cst92xx.h"

namespace brew::drivers {

namespace {
constexpr uint8_t kReadReg[2] = { 0xD0, 0x00 };
constexpr uint8_t kAck = 0xAB;
constexpr uint8_t kStatusDown = 0x06;
constexpr size_t kReportLen = 10;
}  // namespace

bool Cst92xxTouch::begin()
{
    if(irq_) seen_ = irq_->edges();
    return bus_.probe(cfg_.addr);
}

bool Cst92xxTouch::read(hal::TouchPoint & out)
{
    if(irq_) {
        const uint32_t e = irq_->edges();
        const bool fresh = e != seen_;
        seen_ = e;
        if(!fresh && (!down_ || ++quiet_ < kQuietReads)) return false;   // nothing new
        quiet_ = 0;
    }
    if(!readReport(out)) return false;
    down_ = out.pressed;
    return true;
}

bool Cst92xxTouch::readReport(hal::TouchPoint & out)
{
    uint8_t d[kReportLen];
    {
        hal::I2cLock lock(bus_);
        if(!bus_.writeRead(cfg_.addr, kReadReg, sizeof(kReadReg), d, sizeof(d))) return false;
        const uint8_t ack[3] = { kReadReg[0], kReadReg[1], kAck };
        bus_.write(cfg_.addr, ack, sizeof(ack));
    }
    /* Without the check byte the chip has nothing to report (it answers all 0xFF), which is also
     * what it does when a finger lifts without a "lifted" report: so no finger. Holding that as
     * "no sample" instead kept a tap pressed for seconds now and then. */
    if(d[6] != kAck || (d[5] & 0x7F) == 0 || (d[0] & 0x0F) != kStatusDown) {
        out.pressed = false;
        return true;
    }
    int x = (d[1] << 4) | (d[3] >> 4);
    int y = (d[2] << 4) | (d[3] & 0x0F);
    if(cfg_.swap_xy) {
        const int t = x;
        x = y;
        y = t;
    }
    if(cfg_.mirror_x) x = cfg_.width - 1 - x;
    if(cfg_.mirror_y) y = cfg_.height - 1 - y;
    x += cfg_.x_offset;
    y += cfg_.y_offset;
    if(x < 0) x = 0;
    if(y < 0) y = 0;
    if(x > cfg_.width - 1) x = cfg_.width - 1;
    if(y > cfg_.height - 1) y = cfg_.height - 1;
    out.x = static_cast<int16_t>(x);
    out.y = static_cast<int16_t>(y);
    out.pressed = true;
    return true;
}

}  // namespace brew::drivers
