/**
 * BrewDial Web Serial ESP32-S3 Flasher (zero external CDNs).
 *
 * Uses vendored official esptool-js (Apache-2.0) to flash 4 discrete ESP32-S3
 * regions (bootloader, partitions, boot_app0, app) while preserving NVS
 * (0x9000..0xdfff) by default unless the user explicitly checks Erase all flash.
 *
 * Every binary is downloaded and verified for exact byte length and SHA-256
 * digest via WebCrypto BEFORE opening or writing to the serial port.
 */

import { ESPLoader, Transport } from '../vendor/esptool-js/bundle.js';

export const NVS_START = 0x9000;
export const NVS_END = 0xe000; // exclusive (NVS occupies 0x9000..0xdfff)
export const SUPPORTED_CHIP_FAMILY = 'ESP32-S3';

const SHA256_RE = /^[0-9a-f]{64}$/i;
const SAFE_PATH_RE = /^[A-Za-z0-9._/-]+$/;

/**
 * Verify a manifest part path is a safe relative POSIX path with no traversal,
 * protocol scheme, query string, or leading slash.
 */
export function isSafeRelativePath(relPath) {
  if (typeof relPath !== 'string' || relPath.length === 0) return false;
  if (relPath.startsWith('/') || relPath.includes('\\') || relPath.includes(':')) return false;
  if (!SAFE_PATH_RE.test(relPath)) return false;
  const segments = relPath.split('/');
  return segments.every((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
}

/**
 * True if [offset, offset + size) overlaps the ESP32-S3 NVS partition (0x9000..0xdfff).
 */
export function overlapsNvs(offset, size) {
  return offset < NVS_END && (offset + size) > NVS_START;
}

/**
 * Compute lowercase hex SHA-256 digest of an ArrayBuffer or TypedArray via WebCrypto.
 */
export async function sha256Hex(data) {
  if (!globalThis.crypto || !globalThis.crypto.subtle) {
    throw new Error('WebCrypto SHA-256 is unavailable (requires HTTPS or localhost).');
  }
  const view = data instanceof ArrayBuffer
    ? new Uint8Array(data)
    : ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : null;
  if (!view) throw new TypeError('sha256Hex expects an ArrayBuffer or TypedArray');
  const digest = await globalThis.crypto.subtle.digest('SHA-256', view);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Validate a single firmware part entry.
 */
function validatePart(part, variantId, { allowNvsOverlap = false } = {}) {
  if (!part || typeof part !== 'object') {
    throw new Error(`Invalid part entry in variant "${variantId}"`);
  }
  if (!isSafeRelativePath(part.path)) {
    throw new Error(`Unsafe firmware part path "${String(part.path)}" in variant "${variantId}"`);
  }
  if (!Number.isInteger(part.offset) || part.offset < 0) {
    throw new Error(`Invalid flash offset for "${part.path}" in variant "${variantId}"`);
  }
  if (!Number.isInteger(part.size) || part.size <= 0) {
    throw new Error(`Invalid byte size for "${part.path}" in variant "${variantId}"`);
  }
  if (typeof part.sha256 !== 'string' || !SHA256_RE.test(part.sha256)) {
    throw new Error(`Invalid SHA-256 digest for "${part.path}" in variant "${variantId}"`);
  }
  if (!allowNvsOverlap && overlapsNvs(part.offset, part.size)) {
    const startHex = `0x${part.offset.toString(16)}`;
    const endHex = `0x${(part.offset + part.size - 1).toString(16)}`;
    throw new Error(
      `Refusing to flash "${part.path}" (${startHex}..${endHex}): overlaps NVS (0x9000..0xdfff).`,
    );
  }
}

/**
 * Validate a firmware manifest object against BrewDial schema v1.
 * Throws a descriptive Error on any structural, security, or NVS-overlap violation.
 */
export function validateManifest(manifest, { allowNvsOverlap = false } = {}) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('Firmware manifest must be a JSON object.');
  }
  if (manifest.schema !== 1) {
    throw new Error(`Unsupported firmware manifest schema "${String(manifest.schema)}" (expected 1).`);
  }
  if (manifest.chipFamily !== SUPPORTED_CHIP_FAMILY) {
    throw new Error(
      `Unsupported chipFamily "${String(manifest.chipFamily)}" (expected "${SUPPORTED_CHIP_FAMILY}").`,
    );
  }
  if (!Array.isArray(manifest.variants) || manifest.variants.length === 0) {
    throw new Error('Firmware manifest contains no variants.');
  }

  const seenIds = new Set();
  for (const variant of manifest.variants) {
    if (!variant || typeof variant !== 'object') {
      throw new Error('Firmware manifest contains an invalid variant entry.');
    }
    if (typeof variant.id !== 'string' || !variant.id.trim()) {
      throw new Error('Firmware variant is missing an id.');
    }
    if (seenIds.has(variant.id)) {
      throw new Error(`Duplicate firmware variant id "${variant.id}".`);
    }
    seenIds.add(variant.id);

    if (typeof variant.env !== 'string' || !variant.env.trim()) {
      throw new Error(`Firmware variant "${variant.id}" is missing an env name.`);
    }
    if (typeof variant.name !== 'string' || !variant.name.trim()) {
      throw new Error(`Firmware variant "${variant.id}" is missing a display name.`);
    }
    if (typeof variant.description !== 'string') {
      throw new Error(`Firmware variant "${variant.id}" is missing a description.`);
    }
    if (!Array.isArray(variant.parts) || variant.parts.length === 0) {
      throw new Error(`Firmware variant "${variant.id}" has no flash parts.`);
    }

    for (const part of variant.parts) {
      validatePart(part, variant.id, { allowNvsOverlap });
    }

    const sorted = [...variant.parts].sort((a, b) => a.offset - b.offset);
    for (let i = 1; i < sorted.length; i++) {
      const prev = sorted[i - 1];
      const cur = sorted[i];
      if (prev.offset + prev.size > cur.offset) {
        throw new Error(
          `Overlapping flash regions in variant "${variant.id}": "${prev.path}" and "${cur.path}".`,
        );
      }
    }
  }

  return manifest;
}

/**
 * Fetch and validate ./firmware/manifest.json.
 * Gracefully reports { available: false, reason } on HTTP 404 (e.g. local dev preview).
 */
export async function loadManifest(manifestUrl = './firmware/manifest.json', { fetchImpl = globalThis.fetch } = {}) {
  const resolved = new URL(manifestUrl, globalThis.location ? globalThis.location.href : 'http://localhost/');
  const res = await fetchImpl(resolved.href, { cache: 'no-store' });
  if (res.status === 404) {
    return {
      available: false,
      reason: 'Prebuilt firmware images are not hosted on this preview server.',
      manifest: null,
      baseUrl: new URL('.', resolved).href,
    };
  }
  if (!res.ok) {
    throw new Error(`Failed to fetch firmware manifest (HTTP ${res.status}).`);
  }
  const raw = await res.json();
  const manifest = validateManifest(raw);
  return {
    available: true,
    reason: '',
    manifest,
    baseUrl: new URL('.', resolved).href,
  };
}

/**
 * Download every binary part for a variant and verify exact byte size and SHA-256
 * before any serial I/O touches the chip.
 */
export async function downloadAndVerifyParts(
  variant,
  baseUrl,
  { allowNvsOverlap = false, onProgress = null, onLog = null, fetchImpl = globalThis.fetch } = {},
) {
  if (!variant || !Array.isArray(variant.parts) || variant.parts.length === 0) {
    throw new Error('Selected firmware variant has no parts to download.');
  }
  const base = new URL(baseUrl, globalThis.location ? globalThis.location.href : 'http://localhost/');
  const fileArray = [];
  const totalParts = variant.parts.length;

  for (let i = 0; i < totalParts; i++) {
    const part = variant.parts[i];
    validatePart(part, variant.id || 'unknown', { allowNvsOverlap });

    const partUrl = new URL(part.path, base);
    if (partUrl.origin !== base.origin || !partUrl.pathname.startsWith(base.pathname)) {
      throw new Error(`Resolved firmware URL escaped base directory: "${part.path}"`);
    }

    if (onProgress) {
      onProgress({
        stage: 'download',
        percent: Math.round((i / totalParts) * 15),
        message: `Downloading ${part.path} (${i + 1}/${totalParts})…`,
      });
    }
    if (onLog) onLog(`[flash] Downloading ${part.path} (${part.size} B @ 0x${part.offset.toString(16)})`);

    const res = await fetchImpl(partUrl.href, { cache: 'no-store' });
    if (!res.ok) {
      throw new Error(`Failed to download "${part.path}" (HTTP ${res.status}).`);
    }
    const buf = await res.arrayBuffer();
    if (buf.byteLength !== part.size) {
      throw new Error(
        `Size mismatch for "${part.path}": expected ${part.size} bytes, got ${buf.byteLength} bytes.`,
      );
    }

    const actualSha = await sha256Hex(buf);
    if (actualSha !== part.sha256.toLowerCase()) {
      throw new Error(
        `SHA-256 mismatch for "${part.path}": expected ${part.sha256.toLowerCase()}, got ${actualSha}.`,
      );
    }

    if (onLog) onLog(`[flash] Verified ${part.path} (SHA-256 OK)`);
    fileArray.push({
      data: new Uint8Array(buf),
      address: part.offset,
      path: part.path,
      size: part.size,
    });
  }

  if (onProgress) {
    onProgress({
      stage: 'download',
      percent: 15,
      message: `Verified all ${totalParts} firmware regions (SHA-256 OK).`,
    });
  }
  return fileArray;
}

function makeTerminal(onLog) {
  let lineBuf = '';
  const flushLine = (text) => {
    const clean = text.replace(/\r/g, '');
    if (clean && onLog) onLog(`[esptool] ${clean}`);
  };
  return {
    clean() {
      lineBuf = '';
    },
    writeLine(data) {
      const combined = lineBuf + String(data ?? '');
      lineBuf = '';
      for (const line of combined.split('\n')) {
        flushLine(line);
      }
    },
    write(data) {
      lineBuf += String(data ?? '');
      let nl;
      while ((nl = lineBuf.indexOf('\n')) >= 0) {
        flushLine(lineBuf.slice(0, nl));
        lineBuf = lineBuf.slice(nl + 1);
      }
    },
  };
}

/**
 * Flash a validated firmware variant onto an ESP32-S3 SerialPort.
 *
 * Precondition: `port` must be closed (unlocked) before calling `flashVariant`.
 * Postcondition: `transport.disconnect()` is always called in `finally` so the
 * caller can reopen `port` at 115200 and probe the freshly booted firmware.
 */
export async function flashVariant({
  port,
  variant,
  manifest = null,
  baseUrl = './firmware/',
  eraseAll = false,
  onProgress = null,
  onLog = null,
  TransportClass = Transport,
  ESPLoaderClass = ESPLoader,
  fetchImpl = globalThis.fetch,
}) {
  if (!port) throw new Error('No USB serial port selected.');
  if (!variant || typeof variant !== 'object') {
    throw new Error('No firmware variant selected.');
  }

  const doEraseAll = Boolean(eraseAll);
  if (manifest) {
    validateManifest(manifest, { allowNvsOverlap: doEraseAll });
  }

  const emitProgress = (stage, percent, message) => {
    if (onProgress) {
      onProgress({
        stage,
        percent: Math.max(0, Math.min(100, Math.round(percent))),
        message,
      });
    }
  };

  // 1. Download & verify ALL images BEFORE touching the serial port or flash.
  const parts = await downloadAndVerifyParts(variant, baseUrl, {
    allowNvsOverlap: doEraseAll,
    onProgress,
    onLog,
    fetchImpl,
  });

  // 2. Connect to ESP32-S3 ROM bootloader via vendored esptool-js.
  emitProgress('connect', 16, 'Connecting to ESP32-S3 bootloader…');
  if (onLog) onLog('[flash] Connecting to ESP32-S3 bootloader…');

  const transport = new TransportClass(port, false);
  const loader = new ESPLoaderClass({
    transport,
    baudrate: 460800,
    romBaudrate: 115200,
    terminal: makeTerminal(onLog),
  });

  try {
    const chipDesc = await loader.main();
    const chipName = (loader.chip && loader.chip.CHIP_NAME) ? String(loader.chip.CHIP_NAME) : '';
    const chipText = String(chipDesc || chipName || 'Unknown chip');
    if (!/ESP32-S3/i.test(chipText) && !/ESP32-S3/i.test(chipName)) {
      throw new Error(`Unsupported chip "${chipText}". BrewDial requires an ESP32-S3 board.`);
    }

    if (onLog) {
      onLog(
        `[flash] Detected ${chipText} — flashing "${variant.name}" (${doEraseAll ? 'full erase' : 'preserving NVS'})`,
      );
    }

    // 3. Write all 4 discrete regions using Uint8Array (esptool-js@0.8.1 API).
    const partSizes = parts.map((p) => p.data.length);
    const totalBytes = partSizes.reduce((acc, n) => acc + n, 0) || 1;
    const partOffsets = [];
    let acc = 0;
    for (const sz of partSizes) {
      partOffsets.push(acc);
      acc += sz;
    }

    emitProgress(
      'flash',
      20,
      doEraseAll ? 'Erasing entire flash (factory wipe)…' : `Writing ${variant.name}…`,
    );

    await loader.writeFlash({
      fileArray: parts.map((p) => ({ data: p.data, address: p.address })),
      flashSize: 'keep',
      flashMode: 'keep',
      flashFreq: 'keep',
      eraseAll: doEraseAll,
      compress: true,
      reportProgress: (fileIndex, written, total) => {
        const partBytes = partSizes[fileIndex] || total || 0;
        const clamped = total > 0 ? Math.min(written, total) : written;
        const ratio = total > 0 ? clamped / total : 1;
        const overallWritten = (partOffsets[fileIndex] || 0) + Math.round(ratio * partBytes);
        const pct = 20 + (overallWritten / totalBytes) * 75;
        const partPath = (parts[fileIndex] && parts[fileIndex].path) || `part ${fileIndex + 1}`;
        emitProgress(
          'flash',
          pct,
          `Flashing ${partPath} (${fileIndex + 1}/${parts.length})…`,
        );
      },
    });

    // 4. Hard reset chip out of bootloader so new firmware boots immediately.
    emitProgress('reset', 97, 'Resetting board…');
    if (onLog) onLog('[flash] Hard resetting ESP32-S3…');
    if (typeof loader.after === 'function') {
      await loader.after('hard_reset');
    } else if (typeof transport.setDTR === 'function' && typeof transport.setRTS === 'function') {
      await transport.setDTR(false);
      await transport.setRTS(true);
      await new Promise((r) => setTimeout(r, 100));
      await transport.setRTS(false);
    }

    emitProgress('done', 100, 'Firmware installed — rebooting board…');
    if (onLog) onLog('[flash] Flash complete.');
    return {
      chip: chipText,
      variantId: variant.id,
      totalBytes,
    };
  } finally {
    try {
      await transport.disconnect();
    } catch { /* ignore disconnect cleanup error */ }
  }
}
