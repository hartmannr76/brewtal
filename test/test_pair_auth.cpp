/* Pure unit tests for BrewDial WebRTC pairing key encoding and constant-time HMAC hex verification. */
#include "../boards/webrtc/pair_auth.h"
#include "minitest.h"

#include <cstring>

using namespace brew::webrtc;

TEST(pair_auth_base64url_32_bytes)
{
    uint8_t zeros[kPairKeyBytes] = {};
    char out[kPairKeyLen + 1] = {};
    encodeBase64Url32(zeros, out);
    CHECK(std::strlen(out) == kPairKeyLen);
    CHECK(isValidPairKey(out));
    CHECK(std::strcmp(out, "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA") == 0);

    uint8_t ones[kPairKeyBytes];
    std::memset(ones, 0xFF, sizeof(ones));
    encodeBase64Url32(ones, out);
    CHECK(std::strlen(out) == kPairKeyLen);
    CHECK(isValidPairKey(out));
    /* 32 x 0xFF -> 42 '_' followed by '8' (RFC 4648 base64url, unpadded). */
    CHECK(std::strcmp(out, "__________________________________________8") == 0);

    uint8_t seq[kPairKeyBytes];
    for(size_t i = 0; i < kPairKeyBytes; ++i) seq[i] = static_cast<uint8_t>(i);
    encodeBase64Url32(seq, out);
    CHECK(std::strlen(out) == kPairKeyLen);
    CHECK(isValidPairKey(out));
    CHECK(std::strcmp(out, "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8") == 0);
}

TEST(pair_auth_key_validation)
{
    CHECK(!isValidPairKey(nullptr));
    CHECK(!isValidPairKey(""));
    CHECK(!isValidPairKey("short"));
    /* 42 chars (too short) */
    CHECK(!isValidPairKey("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"));
    /* 44 chars (padded or too long) */
    CHECK(!isValidPairKey("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="));
    CHECK(!isValidPairKey("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"));
    /* Standard base64 '+' and '/' must be rejected (base64url uses '-' and '_') */
    CHECK(!isValidPairKey("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA+"));
    CHECK(!isValidPairKey("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/"));
    /* Valid 43-char base64url with '-', '_', digits, mixed case */
    CHECK(isValidPairKey("AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_aBcDe"));
}

TEST(pair_auth_hex_and_constant_time_verify)
{
    const uint8_t nonce[kChallengeBytes] = {
        0x00, 0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd,
        0xef, 0x10, 0x20, 0x30, 0x40, 0x50, 0xfe, 0xff
    };
    char hex[kChallengeHexLen + 1] = {};
    encodeHexLower(nonce, sizeof(nonce), hex);
    CHECK(std::strlen(hex) == kChallengeHexLen);
    CHECK(std::strcmp(hex, "000123456789abcdef1020304050feff") == 0);

    uint8_t digest[kHmacBytes];
    for(size_t i = 0; i < kHmacBytes; ++i) digest[i] = static_cast<uint8_t>(i * 7u + 3u);
    char digest_hex[kHmacHexLen + 1] = {};
    encodeHexLower(digest, sizeof(digest), digest_hex);

    CHECK(verifyAuthHex(digest, digest_hex));

    /* Case-insensitive hex decoding */
    char upper[kHmacHexLen + 1] = {};
    for(size_t i = 0; i < kHmacHexLen; ++i) {
        upper[i] = (digest_hex[i] >= 'a' && digest_hex[i] <= 'f')
                       ? static_cast<char>(digest_hex[i] - 'a' + 'A')
                       : digest_hex[i];
    }
    CHECK(verifyAuthHex(digest, upper));

    /* Single-bit mismatch anywhere must fail */
    for(size_t i = 0; i < kHmacHexLen; ++i) {
        char bad[kHmacHexLen + 1];
        std::memcpy(bad, digest_hex, sizeof(bad));
        bad[i] = (bad[i] == '0') ? '1' : '0';
        CHECK(!verifyAuthHex(digest, bad));
    }

    /* Wrong length / non-hex / null must fail */
    CHECK(!verifyAuthHex(digest, nullptr));
    CHECK(!verifyAuthHex(digest, ""));
    char truncated[kHmacHexLen];
    std::memcpy(truncated, digest_hex, kHmacHexLen - 1);
    truncated[kHmacHexLen - 1] = '\0';
    CHECK(!verifyAuthHex(digest, truncated));

    char too_long[kHmacHexLen + 2];
    std::memcpy(too_long, digest_hex, kHmacHexLen);
    too_long[kHmacHexLen] = '0';
    too_long[kHmacHexLen + 1] = '\0';
    CHECK(!verifyAuthHex(digest, too_long));

    char non_hex[kHmacHexLen + 1];
    std::memcpy(non_hex, digest_hex, sizeof(non_hex));
    non_hex[10] = 'g';
    CHECK(!verifyAuthHex(digest, non_hex));
}
