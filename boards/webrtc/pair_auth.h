/**
 * Pure encoding, validation, and constant-time comparison helpers for BrewDial's
 * per-board 256-bit pairing key and WebRTC DataChannel challenge-response auth.
 *
 * Platform-independent (no ESP-IDF or Arduino headers) so host unit tests in
 * test/test_pair_auth.cpp exercise the exact same routines as the firmware.
 */
#pragma once

#include <cstddef>
#include <cstdint>
#include <cstring>

namespace brew::webrtc {

constexpr size_t kPairKeyBytes = 32;      // 256-bit CSPRNG secret
constexpr size_t kPairKeyLen = 43;        // unpadded base64url(32 bytes)
constexpr size_t kChallengeBytes = 16;    // 128-bit CSPRNG per-session nonce
constexpr size_t kChallengeHexLen = 32;   // 16 bytes -> 32 lowercase hex chars
constexpr size_t kHmacBytes = 32;         // HMAC-SHA256 digest size
constexpr size_t kHmacHexLen = 64;        // 32 bytes -> 64 hex chars

inline void encodeBase64Url32(const uint8_t in[kPairKeyBytes], char out[kPairKeyLen + 1])
{
    static constexpr char kAlpha[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    size_t o = 0;
    for(size_t i = 0; i < 30; i += 3) {
        const uint8_t b0 = in[i];
        const uint8_t b1 = in[i + 1];
        const uint8_t b2 = in[i + 2];
        out[o++] = kAlpha[(b0 >> 2) & 0x3Fu];
        out[o++] = kAlpha[((b0 & 0x03u) << 4) | (b1 >> 4)];
        out[o++] = kAlpha[((b1 & 0x0Fu) << 2) | (b2 >> 6)];
        out[o++] = kAlpha[b2 & 0x3Fu];
    }
    const uint8_t b30 = in[30];
    const uint8_t b31 = in[31];
    out[o++] = kAlpha[(b30 >> 2) & 0x3Fu];
    out[o++] = kAlpha[((b30 & 0x03u) << 4) | (b31 >> 4)];
    out[o++] = kAlpha[(b31 & 0x0Fu) << 2];
    out[o] = '\0';
}

inline bool isBase64UrlChar(char c)
{
    return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '_';
}

inline bool isValidPairKey(const char * key)
{
    if(!key) return false;
    for(size_t i = 0; i < kPairKeyLen; ++i) {
        if(!isBase64UrlChar(key[i])) return false;
    }
    return key[kPairKeyLen] == '\0';
}

inline void encodeHexLower(const uint8_t * in, size_t n, char * out)
{
    static constexpr char kHex[] = "0123456789abcdef";
    for(size_t i = 0; i < n; ++i) {
        out[2 * i] = kHex[(in[i] >> 4) & 0x0Fu];
        out[2 * i + 1] = kHex[in[i] & 0x0Fu];
    }
    out[2 * n] = '\0';
}

inline int hexNibble(char c)
{
    if(c >= '0' && c <= '9') return c - '0';
    if(c >= 'a' && c <= 'f') return 10 + (c - 'a');
    if(c >= 'A' && c <= 'F') return 10 + (c - 'A');
    return -1;
}

inline bool decodeHexBytes(const char * hex, size_t expected_bytes, uint8_t * out)
{
    if(!hex || !out) return false;
    const size_t hex_len = expected_bytes * 2;
    for(size_t i = 0; i < hex_len; ++i) {
        if(hex[i] == '\0') return false;
    }
    if(hex[hex_len] != '\0') return false;
    for(size_t i = 0; i < expected_bytes; ++i) {
        const int hi = hexNibble(hex[2 * i]);
        const int lo = hexNibble(hex[2 * i + 1]);
        if(hi < 0 || lo < 0) return false;
        out[i] = static_cast<uint8_t>((hi << 4) | lo);
    }
    return true;
}

inline bool constantTimeEqual(const uint8_t * a, const uint8_t * b, size_t n)
{
    volatile uint8_t diff = 0;
    for(size_t i = 0; i < n; ++i) {
        diff = static_cast<uint8_t>(diff | static_cast<uint8_t>(a[i] ^ b[i]));
    }
    return diff == 0;
}

inline bool verifyAuthHex(const uint8_t expected_digest[kHmacBytes], const char * received_hex)
{
    uint8_t got[kHmacBytes];
    if(!decodeHexBytes(received_hex, kHmacBytes, got)) {
        std::memset(got, 0, sizeof(got));
        return false;
    }
    const bool ok = constantTimeEqual(expected_digest, got, kHmacBytes);
    std::memset(got, 0, sizeof(got));
    return ok;
}

}  // namespace brew::webrtc
