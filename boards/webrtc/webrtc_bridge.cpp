/**
 * BrewDial WebRTC DataChannel bridge + @BD USB Web Serial provisioning (env controller_devkit_webrtc).
 *
 * 1. USB Web Serial protocol (@BD JSON lines on UART0, 115200 8N1):
 *      {"cmd":"info"}                         -> board id, firmware version, pairing key, Wi-Fi & signaling state
 *      {"cmd":"scan"}                         -> nearby 2.4 GHz Wi-Fi networks
 *      {"cmd":"wifi","ssid":"..","pass":".."} -> saves to NVS (wifi_ssid/wifi_pass) and joins
 *      {"cmd":"forget"}                       -> clears saved Wi-Fi from NVS and disconnects
 *      {"cmd":"rotate_key"}                   -> generates a new 256-bit pairing key, saves to NVS, drops active peer
 * 2. Direct-LAN WebRTC DataChannel (libpeer + libsrtp2), signaled over MQTT-TLS
 *    (mqtts://broker.emqx.io:8883 by default, topic /brewdial-spike/<board-id>/{invoke,result}),
 *    protected by per-board HMAC-SHA256 challenge-response authentication inside DTLS.
 */
#include "webrtc_bridge.h"
#include "pair_auth.h"

#include "brew/codec.h"
#include "brew/drivers/esp32/wifi.h"

#include <Arduino.h>   // Serial (USB-UART0) for Web Serial setup commands & synchronized logging

#include "peer.h"

#include "cJSON.h"
#include "esp_heap_caps.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "mbedtls/md.h"

#include <cmath>
#include <cstdio>
#include <cstring>

#ifndef BREW_SIGNAL_URL
#define BREW_SIGNAL_URL ""
#endif

namespace brew::webrtc {
namespace {

constexpr const char * kFwVersion = "0.1.0";
constexpr const char * kDefaultBroker = "mqtts://broker.emqx.io:8883";
constexpr const char * kSignalTopicPrefix = "/brewdial-spike";
constexpr const char * kKeySsid = "wifi_ssid";
constexpr const char * kKeyPass = "wifi_pass";
constexpr const char * kKeyPair = "pair_key";

constexpr uint32_t kStackBytes = 16384;
constexpr size_t kMaxSsidLen = 32;
constexpr size_t kMaxPassLen = 64;
constexpr size_t kSerialRxCap = 512;

constexpr uint32_t kWifiJoinTimeoutMs = 15000;
constexpr uint32_t kWifiRetryMs = 5000;
constexpr uint32_t kScanTimeoutMs = 5000;
constexpr uint32_t kSignalRetryMs = 5000;
constexpr uint32_t kCheckingTimeoutMs = 20000;
constexpr uint32_t kAuthTimeoutMs = 3000;
constexpr uint32_t kPeerIdleTimeoutMs = 8000;
constexpr uint32_t kStatePeriodMs = 1000;
constexpr uint32_t kHistoryChunkPaceMs = 10;
constexpr uint32_t kRamLogPeriodMs = 30000;

drivers::EspWifi s_wifi;
TeeControlPort * s_port = nullptr;
hal::SettingsStore * s_store = nullptr;
PeerConnection * s_pc = nullptr;
TaskHandle_t s_task = nullptr;

bool s_peer_lib_inited = false;
bool s_sig_up = false;
bool s_open = false;
bool s_authed = false;
bool s_need_reset = false;
const char * s_reset_reason = nullptr;
bool s_push_on_change = false;
int s_sid = -1;
uint16_t s_wire_seq = 0;
uint32_t s_state_seen = 0;
uint32_t s_settings_seen = 0;
bool s_has_sent_state = false;
bool s_has_sent_settings = false;
State s_last_sent_state{};
Settings s_last_sent_settings{};

char s_ssid[kMaxSsidLen + 1] = {};
char s_pass[kMaxPassLen + 1] = {};
char s_pair_key[kPairKeyLen + 1] = {};
char s_challenge[kChallengeHexLen + 1] = {};
char s_url[192] = {};
char s_id[24] = {};

uint32_t s_offer_ms = 0;
uint32_t s_checking_since = 0;
uint32_t s_open_since = 0;
uint32_t s_auth_since = 0;
uint32_t s_last_rx_ms = 0;
uint32_t s_last_state_ms = 0;
uint32_t s_last_hist_ms = 0;
uint32_t s_sig_retry_at = 0;
uint32_t s_wifi_retry_at = 0;
uint32_t s_wifi_join_since = 0;
bool s_was_wifi_up = false;

char s_rx[kSerialRxCap] = {};
size_t s_rx_len = 0;
bool s_rx_overflow = false;
bool s_rx_seen_nonws = false;
bool s_rx_started_json = false;

uint32_t ms() { return static_cast<uint32_t>(esp_timer_get_time() / 1000); }
uint32_t stampMs() { const uint32_t t = ms(); return t ? t : 1u; }
uint32_t afterMs(uint32_t base, uint32_t delta) { const uint32_t t = base + delta; return t ? t : 1u; }
unsigned kb(size_t b) { return static_cast<unsigned>((b + 512) / 1024); }
bool reached(uint32_t now, uint32_t deadline) { return deadline != 0 && static_cast<int32_t>(now - deadline) >= 0; }
bool elapsed(uint32_t now, uint32_t since, uint32_t limit)
{
    return since != 0 && static_cast<int32_t>(now - since) >= static_cast<int32_t>(limit);
}

/* Use Serial.printf (not std::printf) so all UART0 output shares HardwareSerial's mutex and
 * never interleaves mid-line with @BD JSON responses or controller probe logs. */
#define WLOG(fmt, ...) Serial.printf("[%7u][I][webrtc] " fmt "\n", static_cast<unsigned>(ms()), ##__VA_ARGS__)

void formatIp(uint32_t a, char * out, size_t n)
{
    if(!a) {
        out[0] = '\0';
        return;
    }
    std::snprintf(out, n, "%u.%u.%u.%u", static_cast<unsigned>(a >> 24), static_cast<unsigned>((a >> 16) & 0xFF),
                  static_cast<unsigned>((a >> 8) & 0xFF), static_cast<unsigned>(a & 0xFF));
}

void logRam(const char * stage)
{
    WLOG("RAM %-22s internal %3u KB free, largest block %3u KB, lowest ever %3u KB | PSRAM %u KB free | stack left %u B",
         stage, kb(heap_caps_get_free_size(MALLOC_CAP_INTERNAL)), kb(heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL)),
         kb(heap_caps_get_minimum_free_size(MALLOC_CAP_INTERNAL)), kb(heap_caps_get_free_size(MALLOC_CAP_SPIRAM)),
         s_task ? static_cast<unsigned>(uxTaskGetStackHighWaterMark(s_task)) : 0u);
}

int32_t toCenti(float c) { return static_cast<int32_t>(std::lround(c * 100.0f)); }

bool stateChanged(const State & a, const State & b)
{
    return a.temp_valid != b.temp_valid || toCenti(a.setpoint_c[0]) != toCenti(b.setpoint_c[0]) ||
           toCenti(a.setpoint_c[1]) != toCenti(b.setpoint_c[1]) || a.mode != b.mode || a.paused != b.paused ||
           a.action != b.action || a.wanted != b.wanted || a.celsius != b.celsius || a.day != b.day ||
           a.wait_s != b.wait_s || a.reset_id != b.reset_id || std::strncmp(a.batch, b.batch, State::kBatchLen) != 0;
}

bool settingsChanged(const Settings & a, const Settings & b)
{
    if(toCenti(a.heat_diff_c) != toCenti(b.heat_diff_c) || toCenti(a.cool_diff_c) != toCenti(b.cool_diff_c) ||
       a.heat_delay_s != b.heat_delay_s || a.cool_delay_s != b.cool_delay_s ||
       toCenti(a.crash_default_c) != toCenti(b.crash_default_c) || a.profile != b.profile || a.step != b.step ||
       a.override_on != b.override_on || a.simulated != b.simulated || a.nsteps != b.nsteps) {
        return true;
    }
    const uint8_t n = a.nsteps > Settings::kMaxSteps ? Settings::kMaxSteps : a.nsteps;
    for(uint8_t i = 0; i < n; ++i) {
        if(toCenti(a.steps[i].temp_c) != toCenti(b.steps[i].temp_c) || a.steps[i].ramp_h != b.steps[i].ramp_h ||
           a.steps[i].hold_h != b.steps[i].hold_h) {
            return true;
        }
    }
    return false;
}

void replyJson(cJSON * obj)
{
    if(!obj) return;
    char * s = cJSON_PrintUnformatted(obj);
    if(s) {
        Serial.printf("@BD %s\n", s);
        Serial.flush();
        cJSON_free(s);
    }
    cJSON_Delete(obj);
}

void replyError(const char * cmd, const char * err)
{
    cJSON * r = cJSON_CreateObject();
    if(!r) return;
    cJSON_AddBoolToObject(r, "ok", false);
    cJSON_AddStringToObject(r, "cmd", cmd ? cmd : "unknown");
    cJSON_AddStringToObject(r, "err", err ? err : "error");
    replyJson(r);
}

/* ---------------- libpeer callbacks (invoked from webrtcTask) ---------------- */

void stopSignaling();

void clearAuthState()
{
    s_authed = false;
    std::memset(s_challenge, 0, sizeof(s_challenge));
    s_auth_since = 0;
}

void sendWireState(const State & s)
{
    if(s_sid < 0 || !s_pc || !s_open || !s_authed) return;
    uint8_t buf[codec::kMaxEncoded];
    const size_t n = codec::encode(s, s_wire_seq++, buf, sizeof(buf));
    if(n > 0) {
        peer_connection_datachannel_send_binary_sid(s_pc, buf, n, static_cast<uint16_t>(s_sid));
        s_last_sent_state = s;
        s_has_sent_state = true;
        s_last_state_ms = stampMs();
    }
}

void sendWireSettings(const Settings & st)
{
    if(s_sid < 0 || !s_pc || !s_open || !s_authed) return;
    uint8_t buf[codec::kMaxEncoded];
    const size_t n = codec::encode(st, s_wire_seq++, buf, sizeof(buf));
    if(n > 0) {
        peer_connection_datachannel_send_binary_sid(s_pc, buf, n, static_cast<uint16_t>(s_sid));
        s_last_sent_settings = st;
        s_has_sent_settings = true;
    }
}

void sendWireHistory(const HistoryChunk & h)
{
    if(s_sid < 0 || !s_pc || !s_open || !s_authed) return;
    uint8_t buf[codec::kMaxEncoded];
    const size_t n = codec::encode(h, s_wire_seq++, buf, sizeof(buf));
    if(n > 0) {
        peer_connection_datachannel_send_binary_sid(s_pc, buf, n, static_cast<uint16_t>(s_sid));
    }
}

void drainStaleHistory()
{
    if(!s_port) return;
    HistoryChunk drop;
    while(s_port->pollHistory(drop)) {}
}

void onState(PeerConnectionState st, void *)
{
    if(st == PEER_CONNECTION_CHECKING) {
        s_offer_ms = ms();
        s_checking_since = stampMs();
    }
    WLOG("peer connection: %s", peer_connection_state_to_string(st));
    if(st == PEER_CONNECTION_CONNECTED) {
        s_checking_since = 0;
        WLOG("ICE+DTLS took %u ms from the first connectivity check", static_cast<unsigned>(ms() - s_offer_ms));
        logRam("connected");
    }
    if(st == PEER_CONNECTION_CLOSED || st == PEER_CONNECTION_FAILED || st == PEER_CONNECTION_DISCONNECTED) {
        s_open = false;
        s_sid = -1;
        s_checking_since = 0;
        clearAuthState();
        if(!s_reset_reason) s_reset_reason = "peer closed";
        s_need_reset = true;
    }
}

void onOpen(void *)
{
    clearAuthState();
    s_open = true;
    s_open_since = stampMs();
    WLOG("SCTP association up (data channel transport open)");
    logRam("data channel open");
}

void onClose(void *)
{
    s_open = false;
    s_sid = -1;
    clearAuthState();
    if(!s_reset_reason) s_reset_reason = "data channel closed";
    s_need_reset = true;
    WLOG("data channel closed");
    logRam("closed");
}

void onMessage(char * msg, size_t len, void *, uint16_t sid)
{
    if(s_need_reset || !s_pc || !s_open) return;

    const bool first_sid = (s_sid < 0);
    s_sid = static_cast<int>(sid);
    s_last_rx_ms = stampMs();
    if(first_sid) WLOG("phone data channel active (sid=%u)", sid);

    /* Unauthenticated peers may only complete the HMAC-SHA256 challenge-response handshake. */
    if(!s_authed) {
        if(s_challenge[0] == '\0') {
            uint8_t nonce[kChallengeBytes];
            esp_fill_random(nonce, sizeof(nonce));
            encodeHexLower(nonce, sizeof(nonce), s_challenge);
            std::memset(nonce, 0, sizeof(nonce));
            s_auth_since = stampMs();

            char out[80];
            const int n = std::snprintf(out, sizeof(out), "{\"challenge\":\"%s\"}", s_challenge);
            if(n > 0 && static_cast<size_t>(n) < sizeof(out)) {
                peer_connection_datachannel_send_sid(s_pc, out, static_cast<size_t>(n), sid);
            }
            WLOG("auth challenge issued (sid=%u)", sid);
            return;
        }

        cJSON * j = cJSON_ParseWithLength(msg, len);
        if(!j) {
            WLOG("auth (sid %u): non-JSON (%u B)", sid, static_cast<unsigned>(len));
            return;
        }
        const cJSON * jauth = cJSON_GetObjectItem(j, "auth");
        if(!cJSON_IsString(jauth)) {
            cJSON_Delete(j);
            return;
        }

        uint8_t expected[kHmacBytes];
        const mbedtls_md_info_t * md = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
        const int rc = md ? mbedtls_md_hmac(
                                md, reinterpret_cast<const unsigned char *>(s_pair_key), kPairKeyLen,
                                reinterpret_cast<const unsigned char *>(s_challenge), kChallengeHexLen, expected)
                          : -1;
        const bool ok = (rc == 0) && verifyAuthHex(expected, jauth->valuestring);
        std::memset(expected, 0, sizeof(expected));
        cJSON_Delete(j);

        /* Always clear the one-time challenge immediately (no replay across attempts or sessions). */
        std::memset(s_challenge, 0, sizeof(s_challenge));
        s_auth_since = 0;

        if(ok) {
            s_authed = true;
            char out[32];
            const int n = std::snprintf(out, sizeof(out), "{\"auth\":\"ok\"}");
            if(n > 0 && static_cast<size_t>(n) < sizeof(out)) {
                peer_connection_datachannel_send_sid(s_pc, out, static_cast<size_t>(n), sid);
            }
            WLOG("auth ok (sid=%u)", sid);
            /* Drop pre-auth buffered history chunks and request a fresh full sync (State + Settings + History). */
            drainStaleHistory();
            s_has_sent_state = false;
            s_has_sent_settings = false;
            s_state_seen = 0;
            s_settings_seen = 0;
            s_last_state_ms = 0;
            s_last_hist_ms = 0;
            if(s_port) {
                (void)s_port->inject(Command::requestSync());
                s_push_on_change = true;
            }
            if(s_sig_up) {
                stopSignaling();
                logRam("signaling released");
            }
        }
        else {
            char out[32];
            const int n = std::snprintf(out, sizeof(out), "{\"auth\":\"denied\"}");
            if(n > 0 && static_cast<size_t>(n) < sizeof(out)) {
                peer_connection_datachannel_send_sid(s_pc, out, static_cast<size_t>(n), sid);
            }
            WLOG("auth denied (sid=%u)", sid);
            s_reset_reason = "auth denied";
            s_need_reset = true;
        }
        return;
    }

    /* Post-auth binary wire_v1 command frame (proto_ver == 1). */
    if(len >= codec::kHeaderSize && static_cast<uint8_t>(msg[0]) == codec::kProtoVersion) {
        codec::Message m;
        const codec::DecodeResult res = codec::decode(reinterpret_cast<const uint8_t *>(msg), len, m);
        if(res != codec::DecodeResult::Ok || m.type != codec::MsgType::Command) {
            WLOG("wire_v1 (sid %u): ignored frame (res=%u type=%u len=%u)", sid, static_cast<unsigned>(res),
                 static_cast<unsigned>(m.type), static_cast<unsigned>(len));
            return;
        }
        if(s_port) {
            if(m.command.kind == Command::Kind::RequestSync) {
                drainStaleHistory();
                s_has_sent_state = false;
                s_has_sent_settings = false;
                s_settings_seen = 0;
            }
            else {
                State cur;
                (void)s_port->pollState(cur, s_state_seen);
            }
            if(!s_port->inject(m.command)) {
                WLOG("wire_v1 (sid %u): command queue full (kind=%u)", sid, static_cast<unsigned>(m.command.kind));
            }
            else {
                s_push_on_change = true;
                WLOG("wire_v1: cmd kind=%u", static_cast<unsigned>(m.command.kind));
            }
        }
        return;
    }

    /* Post-auth text JSON control frames: ping -> pong (+ board RAM/uptime diagnostics). */
    cJSON * j = cJSON_ParseWithLength(msg, len);
    if(!j) {
        WLOG("phone (sid %u): ignored frame (%u B)", sid, static_cast<unsigned>(len));
        return;
    }

    const cJSON * ping = cJSON_GetObjectItem(j, "ping");
    if(cJSON_IsNumber(ping) && std::isfinite(ping->valuedouble) && s_pc) {
        char out[160];
        const int n = std::snprintf(
            out, sizeof(out), "{\"pong\":%.2f,\"heap\":%u,\"heap_min\":%u,\"stack\":%u,\"up\":%u}", ping->valuedouble,
            static_cast<unsigned>(heap_caps_get_free_size(MALLOC_CAP_INTERNAL)),
            static_cast<unsigned>(heap_caps_get_minimum_free_size(MALLOC_CAP_INTERNAL)),
            static_cast<unsigned>(uxTaskGetStackHighWaterMark(nullptr)), static_cast<unsigned>(ms() / 1000u));
        if(n > 0 && static_cast<size_t>(n) < sizeof(out)) {
            peer_connection_datachannel_send_sid(s_pc, out, static_cast<size_t>(n), sid);
        }
    }

    cJSON_Delete(j);
}

/* ---------------- Wi-Fi + signaling + peer lifecycle ---------------- */

void stopSignaling()
{
    if(!s_sig_up) return;
    peer_signaling_disconnect();
    s_sig_up = false;
}

void destroyPeer()
{
    s_open = false;
    s_sid = -1;
    s_wire_seq = 0;
    s_checking_since = 0;
    s_open_since = 0;
    s_last_rx_ms = 0;
    s_last_state_ms = 0;
    s_last_hist_ms = 0;
    s_push_on_change = false;
    s_has_sent_state = false;
    s_has_sent_settings = false;
    clearAuthState();
    if(s_pc) {
        peer_connection_destroy(s_pc);
        s_pc = nullptr;
    }
}

void ensurePeerReady()
{
    if(s_pc) return;
    if(!s_peer_lib_inited) {
        if(peer_init() != 0) {
            WLOG("peer_init failed");
            return;
        }
        s_peer_lib_inited = true;
    }
    PeerConfiguration cfg = {};
    cfg.ice_servers[0].urls = "stun:stun.l.google.com:19302";
    cfg.audio_codec = CODEC_NONE;
    cfg.video_codec = CODEC_NONE;
    cfg.datachannel = DATA_CHANNEL_STRING;
    s_pc = peer_connection_create(&cfg);
    if(!s_pc) {
        WLOG("peer_connection_create failed");
        return;
    }
    peer_connection_oniceconnectionstatechange(s_pc, onState);
    peer_connection_ondatachannel(s_pc, onMessage, onOpen, onClose);
    logRam("peer ready");
}

void startSignaling()
{
    if(s_wifi.link() != hal::WifiLink::Up) return;
    ensurePeerReady();
    if(!s_pc) return;
    stopSignaling();
    const char * broker = BREW_SIGNAL_URL[0] ? BREW_SIGNAL_URL : kDefaultBroker;
    std::snprintf(s_url, sizeof(s_url), "%s%s/%s", broker, kSignalTopicPrefix, s_id);
    WLOG("signaling via %s", s_url);
    const uint32_t t0 = ms();
    const int rc = peer_signaling_connect(s_url, "", s_pc);
    WLOG("signaling connect %s after %u ms", rc == 0 ? "ok" : "failed", static_cast<unsigned>(ms() - t0));
    s_sig_up = (rc == 0);
    s_sig_retry_at = s_sig_up ? 0 : afterMs(ms(), kSignalRetryMs);
    logRam(s_sig_up ? "signaling up" : "signaling failed");
}

void resetPeerAndSignaling(const char * reason)
{
    WLOG("resetting peer (%s)", reason);
    s_need_reset = false;
    s_reset_reason = nullptr;
    s_sig_retry_at = 0;
    stopSignaling();
    destroyPeer();
    logRam("peer reset");
    if(s_wifi.link() == hal::WifiLink::Up) {
        startSignaling();
    }
}

void beginWifiJoin(const char * ssid, const char * pass)
{
    if(!ssid || !ssid[0]) return;
    WLOG("joining \"%s\"", ssid);
    s_wifi_join_since = ms();
    s_wifi_retry_at = 0;
    s_wifi.connect(ssid, pass ? pass : "");
}

const char * connectWifiBlocking(const char * ssid, const char * pass)
{
    if(!ssid || !ssid[0]) return "empty_ssid";
    stopSignaling();
    destroyPeer();
    s_was_wifi_up = false;
    beginWifiJoin(ssid, pass);

    const uint32_t t0 = ms();
    while(ms() - t0 < kWifiJoinTimeoutMs) {
        const hal::WifiLink l = s_wifi.link();
        if(l == hal::WifiLink::Up) {
            char ip[20];
            formatIp(s_wifi.stationAddress(), ip, sizeof(ip));
            s_was_wifi_up = true;
            s_wifi_join_since = 0;
            WLOG("on Wi-Fi as %s after %u ms", ip, static_cast<unsigned>(ms() - t0));
            logRam("Wi-Fi up");
            return nullptr;
        }
        if(l == hal::WifiLink::WrongPassword) {
            s_wifi_join_since = 0;
            return "wrong_password";
        }
        if(l == hal::WifiLink::NotFound) {
            s_wifi_join_since = 0;
            return "not_found";
        }
        if(l == hal::WifiLink::Failed) {
            s_wifi_join_since = 0;
            return "failed";
        }
        vTaskDelay(pdMS_TO_TICKS(100));
    }
    s_wifi.disconnect();
    s_wifi_join_since = 0;
    return "timeout";
}

void loadCredentials()
{
    s_ssid[0] = '\0';
    s_pass[0] = '\0';
    if(s_store && s_store->getStr(kKeySsid, s_ssid, sizeof(s_ssid)) && s_ssid[0]) {
        if(!s_store->getStr(kKeyPass, s_pass, sizeof(s_pass))) s_pass[0] = '\0';
        WLOG("loaded Wi-Fi \"%s\" from NVS", s_ssid);
        return;
    }
    WLOG("no Wi-Fi saved; connect via USB setup (pwa/setup.html)");
}

void loadOrInitPairKey()
{
    std::memset(s_pair_key, 0, sizeof(s_pair_key));
    if(s_store && s_store->getStr(kKeyPair, s_pair_key, sizeof(s_pair_key)) && isValidPairKey(s_pair_key)) {
        WLOG("loaded pairing key from NVS");
        return;
    }
    uint8_t raw[kPairKeyBytes];
    esp_fill_random(raw, sizeof(raw));
    encodeBase64Url32(raw, s_pair_key);
    std::memset(raw, 0, sizeof(raw));
    if(s_store) {
        const bool saved = s_store->setStr(kKeyPair, s_pair_key) && s_store->commit();
        if(!saved) WLOG("warning: failed to persist pairing key to NVS");
    }
    WLOG("generated new pairing key");
}

/* ---------------- USB Web Serial command handler (@BD) ---------------- */

void handleInfo()
{
    char ip[20];
    formatIp(s_wifi.stationAddress(), ip, sizeof(ip));
    const hal::WifiLink l = s_wifi.link();
    const char * wstate = (l == hal::WifiLink::Up) ? "up" : (l == hal::WifiLink::Connecting) ? "connecting" : "none";

    cJSON * r = cJSON_CreateObject();
    if(!r) return;
    cJSON_AddBoolToObject(r, "ok", true);
    cJSON_AddStringToObject(r, "cmd", "info");
    cJSON_AddStringToObject(r, "app", "brewdial");
    cJSON_AddStringToObject(r, "ver", kFwVersion);
    cJSON_AddStringToObject(r, "id", s_id);
    cJSON_AddStringToObject(r, "key", s_pair_key);
    cJSON_AddStringToObject(r, "wifi", wstate);
    cJSON_AddStringToObject(r, "ssid", s_ssid);
    cJSON_AddStringToObject(r, "ip", ip);
    cJSON_AddStringToObject(r, "signal", s_sig_up ? "up" : "down");
    cJSON_AddStringToObject(r, "pc", s_pc ? peer_connection_state_to_string(peer_connection_get_state(s_pc)) : "none");
    cJSON_AddNumberToObject(r, "heap", static_cast<double>(heap_caps_get_free_size(MALLOC_CAP_INTERNAL)));
    replyJson(r);
}

void handleScan()
{
    if(!s_wifi.startScan()) {
        cJSON * r = cJSON_CreateObject();
        if(!r) return;
        cJSON_AddBoolToObject(r, "ok", false);
        cJSON_AddStringToObject(r, "cmd", "scan");
        cJSON_AddStringToObject(r, "err", "scan_busy");
        cJSON_AddArrayToObject(r, "networks");
        replyJson(r);
        return;
    }

    hal::WifiNetwork nets[16];
    int n = -1;
    const uint32_t t0 = ms();
    while(ms() - t0 < kScanTimeoutMs) {
        n = s_wifi.scanResults(nets, 16);
        if(n >= 0) break;
        vTaskDelay(pdMS_TO_TICKS(100));
    }

    cJSON * r = cJSON_CreateObject();
    if(!r) return;
    cJSON_AddBoolToObject(r, "ok", n >= 0);
    cJSON_AddStringToObject(r, "cmd", "scan");
    if(n < 0) cJSON_AddStringToObject(r, "err", "scan_timeout");
    cJSON * arr = cJSON_AddArrayToObject(r, "networks");
    for(int i = 0; i < n; ++i) {
        cJSON * o = cJSON_CreateObject();
        if(!o) break;
        cJSON_AddStringToObject(o, "ssid", nets[i].ssid);
        cJSON_AddNumberToObject(o, "rssi", nets[i].rssi);
        cJSON_AddBoolToObject(o, "sec", nets[i].secured);
        cJSON_AddItemToArray(arr, o);
    }
    replyJson(r);
}

void handleWifi(const cJSON * req)
{
    const cJSON * jssid = cJSON_GetObjectItem(req, "ssid");
    const cJSON * jpass = cJSON_GetObjectItem(req, "pass");
    if(!cJSON_IsString(jssid) || !jssid->valuestring[0]) {
        replyError("wifi", "missing_ssid");
        return;
    }
    const size_t ssid_len = std::strlen(jssid->valuestring);
    if(ssid_len > kMaxSsidLen) {
        replyError("wifi", "ssid_too_long");
        return;
    }
    const char * pass = cJSON_IsString(jpass) ? jpass->valuestring : "";
    if(std::strlen(pass) > kMaxPassLen) {
        replyError("wifi", "pass_too_long");
        return;
    }

    const char * err = connectWifiBlocking(jssid->valuestring, pass);
    if(!err) {
        std::snprintf(s_ssid, sizeof(s_ssid), "%s", jssid->valuestring);
        std::snprintf(s_pass, sizeof(s_pass), "%s", pass);
        if(s_store) {
            const bool saved = s_store->setStr(kKeySsid, s_ssid) && s_store->setStr(kKeyPass, s_pass) && s_store->commit();
            if(!saved) WLOG("warning: failed to persist Wi-Fi credentials to NVS");
        }
        startSignaling();
    }
    else if(s_ssid[0]) {
        /* Leave previously saved NVS credentials untouched and schedule reconnect. */
        s_wifi_retry_at = afterMs(ms(), kWifiRetryMs);
    }

    char ip[20];
    formatIp(s_wifi.stationAddress(), ip, sizeof(ip));
    cJSON * r = cJSON_CreateObject();
    if(!r) return;
    cJSON_AddBoolToObject(r, "ok", err == nullptr);
    cJSON_AddStringToObject(r, "cmd", "wifi");
    cJSON_AddStringToObject(r, "id", s_id);
    cJSON_AddStringToObject(r, "ssid", s_ssid);
    cJSON_AddStringToObject(r, "ip", ip);
    cJSON_AddStringToObject(r, "signal", s_sig_up ? "up" : "down");
    if(err) cJSON_AddStringToObject(r, "err", err);
    replyJson(r);
}

void handleForget()
{
    stopSignaling();
    destroyPeer();
    s_wifi.disconnect();
    s_was_wifi_up = false;
    s_wifi_retry_at = 0;
    s_wifi_join_since = 0;
    std::memset(s_ssid, 0, sizeof(s_ssid));
    std::memset(s_pass, 0, sizeof(s_pass));
    if(s_store) {
        s_store->setStr(kKeySsid, "");
        s_store->setStr(kKeyPass, "");
        s_store->commit();
    }
    WLOG("forgot Wi-Fi credentials");
    cJSON * r = cJSON_CreateObject();
    if(!r) return;
    cJSON_AddBoolToObject(r, "ok", true);
    cJSON_AddStringToObject(r, "cmd", "forget");
    replyJson(r);
}

void handleRotateKey()
{
    uint8_t raw[kPairKeyBytes];
    esp_fill_random(raw, sizeof(raw));
    char next_key[kPairKeyLen + 1];
    encodeBase64Url32(raw, next_key);
    std::memset(raw, 0, sizeof(raw));

    if(s_store && !(s_store->setStr(kKeyPair, next_key) && s_store->commit())) {
        std::memset(next_key, 0, sizeof(next_key));
        replyError("rotate_key", "nvs_save_failed");
        return;
    }
    std::memcpy(s_pair_key, next_key, sizeof(s_pair_key));
    std::memset(next_key, 0, sizeof(next_key));
    WLOG("pairing key rotated");

    resetPeerAndSignaling("key rotated");

    cJSON * r = cJSON_CreateObject();
    if(!r) return;
    cJSON_AddBoolToObject(r, "ok", true);
    cJSON_AddStringToObject(r, "cmd", "rotate_key");
    cJSON_AddStringToObject(r, "key", s_pair_key);
    replyJson(r);
}

void handleSerialLine(const char * line)
{
    while(*line == ' ' || *line == '\t') ++line;
    if(*line != '{') return;   // ignore stray non-JSON terminal input

    cJSON * req = cJSON_Parse(line);
    if(!req) {
        replyError("unknown", "invalid_json");
        return;
    }
    const cJSON * cmd = cJSON_GetObjectItem(req, "cmd");
    if(cJSON_IsString(cmd)) {
        if(std::strcmp(cmd->valuestring, "info") == 0)            handleInfo();
        else if(std::strcmp(cmd->valuestring, "scan") == 0)       handleScan();
        else if(std::strcmp(cmd->valuestring, "wifi") == 0)       handleWifi(req);
        else if(std::strcmp(cmd->valuestring, "forget") == 0)     handleForget();
        else if(std::strcmp(cmd->valuestring, "rotate_key") == 0) handleRotateKey();
        else                                                      replyError(cmd->valuestring, "unknown_cmd");
    }
    else {
        replyError("unknown", "missing_cmd");
    }
    cJSON_Delete(req);
}

void pollSerial()
{
    while(Serial.available() > 0) {
        const int ch = Serial.read();
        if(ch < 0) break;
        if(ch == '\n' || ch == '\r') {
            if(s_rx_overflow) {
                if(s_rx_started_json) replyError("unknown", "line_too_long");
            }
            else if(s_rx_len > 0) {
                s_rx[s_rx_len] = '\0';
                handleSerialLine(s_rx);
            }
            s_rx_len = 0;
            s_rx_overflow = false;
            s_rx_seen_nonws = false;
            s_rx_started_json = false;
        }
        else if(!s_rx_overflow) {
            if(!s_rx_seen_nonws && ch != ' ' && ch != '\t') {
                s_rx_seen_nonws = true;
                s_rx_started_json = (ch == '{');
            }
            if(s_rx_len + 1 < sizeof(s_rx)) {
                s_rx[s_rx_len++] = static_cast<char>(ch);
            }
            else {
                s_rx_overflow = true;
            }
        }
    }
}

/* ---------------- main task ---------------- */

void webrtcTask(void *)
{
    logRam("start");
    if(!s_wifi.begin()) {
        WLOG("Wi-Fi radio init failed");
    }
    std::snprintf(s_id, sizeof(s_id), "bd-%08x", static_cast<unsigned>(s_wifi.deviceId()));
    WLOG("board id %s (fw %s)", s_id, kFwVersion);
    loadCredentials();
    loadOrInitPairKey();

    if(s_ssid[0]) {
        /* Non-blocking join so @BD info responds immediately during boot. */
        beginWifiJoin(s_ssid, s_pass);
    }

    uint32_t last_ram = 0;

    for(;;) {
        pollSerial();

        const uint32_t now = ms();
        const hal::WifiLink link = s_wifi.link();
        const bool wifi_up = (link == hal::WifiLink::Up);

        /* Track Wi-Fi state transitions and auto-reconnect if saved credentials exist. */
        if(wifi_up && !s_was_wifi_up) {
            s_was_wifi_up = true;
            s_wifi_join_since = 0;
            s_wifi_retry_at = 0;
            char ip[20];
            formatIp(s_wifi.stationAddress(), ip, sizeof(ip));
            WLOG("Wi-Fi up as %s", ip);
            logRam("Wi-Fi up");
            startSignaling();
        }
        else if(!wifi_up && s_was_wifi_up) {
            s_was_wifi_up = false;
            WLOG("Wi-Fi link lost");
            stopSignaling();
            destroyPeer();
            if(s_ssid[0]) s_wifi_retry_at = afterMs(now, kSignalRetryMs);
        }
        else if(!wifi_up && s_ssid[0]) {
            if(link == hal::WifiLink::Connecting) {
                if(elapsed(now, s_wifi_join_since, kWifiJoinTimeoutMs)) {
                    WLOG("Wi-Fi join timed out; retrying in %u s", static_cast<unsigned>(kWifiRetryMs / 1000u));
                    s_wifi.disconnect();
                    s_wifi_join_since = 0;
                    s_wifi_retry_at = afterMs(now, kWifiRetryMs);
                }
            }
            else if(s_wifi_join_since != 0) {
                WLOG("Wi-Fi join failed (state=%u); retrying in %u s", static_cast<unsigned>(link),
                     static_cast<unsigned>(kWifiRetryMs / 1000u));
                s_wifi_join_since = 0;
                s_wifi_retry_at = afterMs(now, kWifiRetryMs);
            }
            else if(reached(now, s_wifi_retry_at)) {
                beginWifiJoin(s_ssid, s_pass);
            }
        }

        const PeerConnectionState pcst = s_pc ? peer_connection_get_state(s_pc) : PEER_CONNECTION_CLOSED;
        const bool busy = (pcst == PEER_CONNECTION_CHECKING || pcst == PEER_CONNECTION_CONNECTED);

        /* Once the direct-LAN DataChannel is authenticated and live, drop the MQTT signaling TLS
         * socket to reclaim ~20 KB of internal RAM (it reconnects automatically when the peer leaves). */
        if(s_open && s_authed && s_sid >= 0 && s_sig_up) {
            stopSignaling();
            logRam("signaling released");
        }

        /* Don't let the 30 ms MQTT select() stall ICE/DTLS or DataChannel RTT while a phone is active. */
        if(s_sig_up && !busy) {
            if(peer_signaling_loop() < 0) {
                WLOG("signaling link dropped; reconnecting in %u s", static_cast<unsigned>(kSignalRetryMs / 1000u));
                stopSignaling();
                s_sig_retry_at = afterMs(now, kSignalRetryMs);
            }
        }
        else if(!s_sig_up && !busy && wifi_up && (s_sig_retry_at == 0 || reached(now, s_sig_retry_at))) {
            s_sig_retry_at = 0;
            startSignaling();
        }

        if(s_pc) peer_connection_loop(s_pc);

        /* Re-sample time and peer state AFTER peer_connection_loop(): callbacks inside the loop
         * stamp s_checking_since / s_open_since / s_auth_since / s_last_rx_ms with a newer ms() than `now`. */
        const uint32_t after = ms();
        const PeerConnectionState pcst_after = s_pc ? peer_connection_get_state(s_pc) : PEER_CONNECTION_CLOSED;

        /* Watchdogs for peer close/auth rejection, abandoned handshakes, auth timeout, and silent peers (PWA pings every 3 s). */
        if(s_need_reset) {
            resetPeerAndSignaling(s_reset_reason ? s_reset_reason : "peer closed");
        }
        else if(pcst_after == PEER_CONNECTION_CHECKING && elapsed(after, s_checking_since, kCheckingTimeoutMs)) {
            resetPeerAndSignaling("handshake timeout");
        }
        else if(s_open && !s_authed && elapsed(after, s_auth_since ? s_auth_since : s_open_since, kAuthTimeoutMs)) {
            resetPeerAndSignaling("auth timeout");
        }
        else if(s_open && elapsed(after, s_last_rx_ms, kPeerIdleTimeoutMs)) {
            resetPeerAndSignaling("peer idle timeout");
        }
        else if(s_open && s_sid < 0 && elapsed(after, s_open_since, kPeerIdleTimeoutMs)) {
            resetPeerAndSignaling("channel open without traffic");
        }

        /* Push binary wire_v1 State (on change or every 1 s), Settings (on change), and paced HistoryChunks. */
        if(s_open && s_authed && s_sid >= 0 && s_port) {
            State s;
            const bool got_state = s_port->pollState(s, s_state_seen);
            if(got_state && (s_push_on_change || !s_has_sent_state || stateChanged(s, s_last_sent_state))) {
                s_push_on_change = false;
                sendWireState(s);
            }
            else if(s_last_state_ms == 0 || elapsed(after, s_last_state_ms, kStatePeriodMs)) {
                if(got_state || s_port->snapshot(s)) sendWireState(s);
                else s_last_state_ms = after ? after : 1u;
            }

            Settings st;
            if(s_port->pollSettings(st, s_settings_seen) && (!s_has_sent_settings || settingsChanged(st, s_last_sent_settings))) {
                sendWireSettings(st);
            }

            if(s_last_hist_ms == 0 || elapsed(after, s_last_hist_ms, kHistoryChunkPaceMs)) {
                HistoryChunk hc;
                if(s_port->pollHistory(hc)) {
                    sendWireHistory(hc);
                    s_last_hist_ms = after ? after : 1u;
                }
            }
        }

        if(last_ram == 0 || elapsed(after, last_ram, kRamLogPeriodMs)) {
            last_ram = after ? after : 1u;
            logRam(s_open ? "steady (phone on)" : "steady (idle)");
        }
        vTaskDelay(pdMS_TO_TICKS(2));
    }
}

}  // namespace

void start(TeeControlPort & port, hal::SettingsStore * wifi_store)
{
    s_port = &port;
    s_store = wifi_store;
    if(xTaskCreatePinnedToCore(webrtcTask, "webrtc", kStackBytes, nullptr, 4, &s_task, 0) != pdPASS) {
        Serial.println("[webrtc] could not start task (insufficient internal RAM)");
    }
}

}  // namespace brew::webrtc
