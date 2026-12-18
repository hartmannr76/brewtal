#include "brew/drivers/esp32/spi.h"
#include "brew/drivers/esp32/log.h"

#include "driver/spi_master.h"
#include "esp_log.h"

#include <cstring>

namespace brew::drivers {

namespace {
const char * TAG = "brew.spi";
}  // namespace

bool EspSpiDevice::begin()
{
    if(dev_) return true;

    const auto host = static_cast<spi_host_device_t>(cfg_.host);
    spi_bus_config_t bc = {};
    bc.mosi_io_num = cfg_.mosi;
    bc.miso_io_num = cfg_.miso;
    bc.sclk_io_num = cfg_.sclk;
    bc.quadwp_io_num = -1;
    bc.quadhd_io_num = -1;
    bc.max_transfer_sz = 64;

    esp_err_t err = spi_bus_initialize(host, &bc, SPI_DMA_DISABLED);
    if(err != ESP_OK && err != ESP_ERR_INVALID_STATE) {
        BREW_LOGE(TAG, "spi_bus_initialize(host=%d): %s", cfg_.host, esp_err_to_name(err));
        return false;
    }

    spi_device_interface_config_t dc = {};
    dc.mode = cfg_.mode;
    dc.clock_speed_hz = cfg_.clock_hz;
    dc.spics_io_num = cfg_.cs;
    dc.cs_ena_pretrans = 2;
    dc.cs_ena_posttrans = 2;
    dc.queue_size = 1;

    spi_device_handle_t handle = nullptr;
    err = spi_bus_add_device(host, &dc, &handle);
    if(err != ESP_OK) {
        BREW_LOGE(TAG, "spi_bus_add_device(cs=%d): %s", cfg_.cs, esp_err_to_name(err));
        return false;
    }
    dev_ = handle;
    return true;
}

bool EspSpiDevice::transfer(const uint8_t * tx, uint8_t * rx, size_t n)
{
    if(!dev_ || n == 0) return false;

    uint8_t zeros[16] = {};
    spi_transaction_t t = {};
    t.length = n * 8;
    t.tx_buffer = tx ? tx : (n <= sizeof(zeros) ? zeros : nullptr);
    t.rx_buffer = rx;

    const esp_err_t err = spi_device_polling_transmit(static_cast<spi_device_handle_t>(dev_), &t);
    if(err != ESP_OK) {
        BREW_LOGE(TAG, "spi transfer(%u B): %s", static_cast<unsigned>(n), esp_err_to_name(err));
        return false;
    }
    return true;
}

}  // namespace brew::drivers
