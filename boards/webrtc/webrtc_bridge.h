/**
 * Direct-LAN WebRTC DataChannel bridge + @BD USB Web Serial Wi-Fi provisioning.
 *
 * Runs in its own FreeRTOS task on core 0 (env controller_devkit_webrtc):
 *   - Reads/writes Wi-Fi credentials in the dedicated "brew_wifi" NVS namespace
 *   - Serves @BD JSON-line commands on USB UART0 (info, scan, wifi, forget) for pwa/setup.html
 *   - Connects to the MQTT signaling broker and serves a direct-LAN WebRTC DataChannel to pwa/
 *   - Mirrors Controller state and injects setpoint commands lock-free via TeeControlPort
 */
#pragma once

#include "brew/drivers/interfaces/platform.h"
#include "brew/tee_control_port.h"

namespace brew::webrtc {

/** Starts the WebRTC + USB Web Serial provisioning task. */
void start(TeeControlPort & port, hal::SettingsStore * wifi_store);

}  // namespace brew::webrtc
