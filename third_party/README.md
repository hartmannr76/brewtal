# third_party

Vendored libraries for BrewDial's direct-LAN WebRTC DataChannel (`controller_devkit_webrtc`).
They live under `third_party/`, outside `lib/` and `boards/`, so `tools/check_rules.py` does not
apply BrewDial's internal layering and wire-format rules to upstream C code. PlatformIO envs opt
in with `lib_extra_dirs = lib/drivers, lib/fonts, third_party`.

| Folder             | Upstream                                                             | Version / commit                           | License      |
|--------------------|----------------------------------------------------------------------|--------------------------------------------|--------------|
| `libpeer`          | https://github.com/sepfy/libpeer                                     | `5b849de378545c31d34759a145413846953e1366` | MIT          |
| `libpeer/coreMQTT` | https://github.com/FreeRTOS/coreMQTT (libpeer submodule)             | as pinned by libpeer at that commit        | MIT          |
| `libpeer/coreHTTP` | https://github.com/FreeRTOS/coreHTTP (libpeer submodule, with llhttp)| as pinned by libpeer at that commit        | MIT          |
| `libsrtp`          | https://github.com/cisco/libsrtp (libpeer submodule)                 | 2.4.2                                      | BSD-3-Clause |

What was copied: `libpeer/src/`, `coreMQTT/source/`, `coreHTTP/source/`, and `libsrtp`
`srtp/`, `include/`, and `crypto/` (internal software crypto only; OpenSSL, NSS, mbedTLS, and
GCM backends omitted).

## Local patches against upstream

- `libsrtp/srtp/srtp.c:2950`: changed `uint32_t ssrc` to `unsigned int ssrc` to match `srtp.h:617`
  under Xtensa newlib + GCC 14 (where `uint32_t` is `unsigned long`).
- `libpeer/src/ssl_transport.c`: use a 5 s read timeout during `mbedtls_ssl_handshake()` before
  dropping to `CONFIG_TLS_READ_TIMEOUT` (30 ms) for the main loop; map `MBEDTLS_ERR_SSL_TIMEOUT` /
  `WANT_READ` / `WANT_WRITE` to `0` bytes in `ssl_transport_recv()` so `coreMQTT` treats idle
  polls as no-data rather than a fatal error; initialize `tcp_socket.fd = -1` and call
  `ssl_transport_disconnect()` on connect error paths to prevent heap/FD leaks across retries.
- `libpeer/src/socket.c`: set `fd = -1` after `close()` in `udp_socket_close()` /
  `tcp_socket_close()` to guard against double-close.
- `libpeer/src/dtls_srtp.c`: seed `ctr_drbg` before `mbedtls_ssl_cookie_setup()` under mbedTLS 3.x
  (upstream seeded it later inside `dtls_srtp_selfsign_cert()`, failing with `-0x0020` in server
  role); accept DTLS alert records (`0x15`) in `dtls_srtp_probe()` so `close_notify` is decoded.
- `libpeer/src/peer_connection.c`: clamp SDP line length in `peer_connection_set_remote_description()`
  to `sizeof(buf) - 1` to prevent stack overflow on long lines and validate prefix/length on
  `a=fingerprint:sha-256 ` and `a=ice-ufrag:` to prevent out-of-bounds stack reads on short lines;
  transition to `PEER_CONNECTION_CLOSED` when `dtls_srtp_read()` returns
  `MBEDTLS_ERR_SSL_PEER_CLOSE_NOTIFY`; added `peer_connection_datachannel_send_binary_sid()` (and
  declaration in `peer_connection.h`) so a single DataChannel can send `PPID_BINARY` (53) `wire_v1`
  frames alongside `PPID_STRING` (51) JSON auth/ping frames.
- `libpeer/src/peer_signaling.c`: zero `g_ps` at the start of `peer_signaling_connect()` and
  validate URL/path parsing; use `cJSON_ParseWithLength(msg, size)` on MQTT payloads; fix upstream
  `!item && !cJSON_Is...` boolean typos to `!item || !cJSON_Is...` to prevent NULL dereference on
  malformed JSON-RPC messages.
- `libpeer/src/sctp.c`: flush `SCTP_SACK` and `SCTP_COOKIE_ACK` before invoking `sctp->onmessage()`
  and `sctp->onopen()` so synchronous replies calling `sctp_outgoing_data()` do not overwrite the
  pending control reply in the shared `sctp->buf` (which previously caused SCTP RTO retransmits);
  allow bundled `SCTP_DATA` chunks in a single SCTP packet by removing the early `pos = len` exit
  and explicitly zeroing `sack_chunk` gap/dup counters and `DATA_CHANNEL_ACK` padding bytes before
  flushing replies across chunks.
- `libpeer/src/agent.c`, `address.c`, `ice.c`, `stun.c`, `peer_connection.c`: implement RFC 8445
  §7.3.1.3 peer-reflexive (`prflx`) remote candidate learning and §7.3.1.4 triggered connectivity
  checks in `agent_process_stun_request()` after STUN FINGERPRINT + HMAC-SHA1 validation (deduplicated
  by family+IP+port via a real `addr_equal()` implementation, bounded by `AGENT_MAX_CANDIDATES` /
  `AGENT_MAX_CANDIDATE_PAIRS`, with `ICE_CANDIDATE_TYPE_PRFLX` type preference 110); keep polling
  `agent_recv()` in `agent_connectivity_check()` even when SDP has 0 resolvable candidates (e.g.
  `.local` mDNS); drive the active `nominated_pair` first in `agent_select_candidate_pair()`; require
  source-address match in `agent_process_stun_response()`; harden STUN packet/attribute length bounds
  in `stun.c` and `agent_recv()` and guard candidate/pair array limits across `agent.c` and
  `peer_connection_add_ice_candidate()`.

What was added: the two `library.json` manifests, `libsrtp/config/config.h` (replaces CMake's
generated header), and the shim headers in each `export/` directory.

Not used: libpeer's `usrsctp` and `mbedtls` submodules. On ESP32-S3, libpeer uses its built-in
minimal SCTP (`CONFIG_USE_USRSCTP=0`) and ESP-IDF's mbedTLS 3.6 (which includes DTLS and
DTLS-SRTP).
