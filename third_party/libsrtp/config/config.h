/* libsrtp 2.4.2 build configuration for ESP32 (xtensa, little-endian, newlib + lwIP).
 * Hand-written stand-in for the config.h that libsrtp's CMake generates from config_in_cmake.h.
 * Internal crypto only (no OpenSSL / NSS / mbedTLS backend, no GCM): BrewDial uses WebRTC data
 * channels only, so SRTP is initialised but never protects a packet. */
#ifndef BREWDIAL_LIBSRTP_CONFIG_H
#define BREWDIAL_LIBSRTP_CONFIG_H

#define PACKAGE_VERSION "2.4.2"
#define PACKAGE_STRING "libsrtp2 2.4.2"

/* Xtensa faults on unaligned word access: take libsrtp's byte-wise (RISC) paths. */
#define CPU_RISC 1
/* #undef WORDS_BIGENDIAN */

#define HAVE_ARPA_INET_H 1
#define HAVE_INTTYPES_H 1
#define HAVE_NETINET_IN_H 1
#define HAVE_STDINT_H 1
#define HAVE_STDLIB_H 1
#define HAVE_SYS_SOCKET_H 1
#define HAVE_SYS_TYPES_H 1
#define HAVE_UNISTD_H 1

#define HAVE_UINT8_T 1
#define HAVE_UINT16_T 1
#define HAVE_UINT32_T 1
#define HAVE_UINT64_T 1
#define HAVE_INT32_T 1

#define SIZEOF_UNSIGNED_LONG 4
#define SIZEOF_UNSIGNED_LONG_LONG 8

#define HAVE_INLINE 1

#endif
