/**
 * SPI device on an ESP-IDF master bus (driver/spi_master). ESP-IDF APIs only (no Arduino).
 */
#pragma once

#include "brew/drivers/interfaces/io.h"

#include <cstddef>
#include <cstdint>

namespace brew::drivers {

class EspSpiDevice final : public hal::SpiDevice {
public:
    struct Config {
        int     host = 1;           // 1 = SPI2_HOST on ESP32-S3
        int     mosi = -1;
        int     miso = -1;
        int     sclk = -1;
        int     cs = -1;
        uint8_t mode = 1;           // SPI mode 0..3 (MAX31865 requires mode 1 or 3)
        int     clock_hz = 1000000; // 1 MHz: solid over jumper wires
    };

    explicit EspSpiDevice(const Config & cfg) : cfg_(cfg) {}

    bool begin() override;
    bool transfer(const uint8_t * tx, uint8_t * rx, size_t n) override;

private:
    Config cfg_;
    void * dev_ = nullptr;   // spi_device_handle_t
};

}  // namespace brew::drivers
