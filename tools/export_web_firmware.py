#!/usr/bin/env python3
"""
Export BrewDial ESP32-S3 WebRTC controller firmware images for the one-click browser flasher.

Produces <out>/manifest.json and 4 discrete flash-region binaries per variant:
  - 0x0000  bootloader.bin
  - 0x8000  partitions.bin
  - 0xe000  boot_app0.bin
  - 0x10000 firmware.bin

CRITICAL NVS SAFETY:
Never exports a padded 0x0 merged factory binary (which would zero/overwrite NVS at
0x9000..0xdfff). Every exported part is mathematically verified against the compiled
partition table so NVS (saved Wi-Fi credentials and 256-bit pair_key) is preserved
across firmware updates and probe-variant switches.

Usage:
  python tools/export_web_firmware.py --out <outdir> [--pio-dir .pio/build] [--commit <sha>] [--version <ver>]
"""

from __future__ import annotations

import argparse
import configparser
import hashlib
import json
import os
import re
import shutil
import struct
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

SCHEMA_VERSION = 1
CHIP_FAMILY = "ESP32-S3"
FLASH_MODE = "dio"
FLASH_FREQ = "80m"
FLASH_SIZE = "8MB"

BOOTLOADER_OFFSET = 0x0
PARTITIONS_OFFSET = 0x8000
NVS_START = 0x9000
NVS_END = 0xE000  # exclusive (0x9000..0xdfff)
BOOT_APP0_OFFSET = 0xE000
APP0_OFFSET = 0x10000

ESP_IMAGE_MAGIC = 0xE9
PARTITION_MAGIC = 0x50AA  # little-endian 0xAA 0x50
PARTITION_ENTRY_FMT = "<HBBII16sI"
PARTITION_ENTRY_SIZE = struct.calcsize(PARTITION_ENTRY_FMT)

VARIANTS: tuple[dict[str, str], ...] = (
    {
        "id": "demo",
        "env": "controller_devkit_webrtc",
        "name": "Demo (Simulated Fermenter)",
        "description": "No probe required — simulates a fermenter for testing the PWA.",
    },
    {
        "id": "ds18b20",
        "env": "controller_devkit_webrtc_ds18b20",
        "name": "DS18B20 1-Wire Probe",
        "description": "Real DS18B20 temperature probe on GPIO5 with heating/cooling relays.",
    },
    {
        "id": "pt100",
        "env": "controller_devkit_webrtc_pt100",
        "name": "MAX31865 PT100 RTD",
        "description": "Real 3-wire PT100 RTD on MAX31865 SPI breakout with heating/cooling relays.",
    },
)


def repo_root() -> Path:
    return Path(__file__).resolve().parent.parent


def detect_commit(root: Path) -> str:
    try:
        out = subprocess.check_output(
            ["git", "rev-parse", "--short", "HEAD"],
            cwd=str(root),
            stderr=subprocess.DEVNULL,
            text=True,
        ).strip()
        if out:
            return out
    except Exception:
        pass
    return "unknown"


def detect_version(root: Path) -> str:
    bridge = root / "boards" / "webrtc" / "webrtc_bridge.cpp"
    if bridge.is_file():
        text = bridge.read_text(encoding="utf-8", errors="replace")
        m = re.search(r'kFwVersion\s*=\s*"([^"]+)"', text)
        if m:
            return m.group(1)
    return "0.1.0"


def read_pio_core_dir(root: Path) -> Path | None:
    ini = root / "platformio.ini"
    if not ini.is_file():
        return None
    cp = configparser.ConfigParser(interpolation=None)
    try:
        cp.read(ini, encoding="utf-8")
        raw = cp.get("platformio", "core_dir", fallback="").strip()
        if raw:
            return Path(os.path.expanduser(raw)).resolve()
    except Exception:
        return None
    return None


def find_boot_app0(
    root: Path,
    pio_dir: Path,
    env_names: list[str],
    explicit: Path | None,
) -> Path:
    if explicit is not None:
        p = explicit.resolve()
        if not p.is_file():
            raise FileNotFoundError(f"Explicit --boot-app0 not found: {p}")
        return p

    # 1. Check build directories (and optional idedata.json if generated).
    for env_name in env_names:
        env_dir = pio_dir / env_name
        candidate = env_dir / "boot_app0.bin"
        if candidate.is_file():
            return candidate.resolve()
        idedata = env_dir / "idedata.json"
        if idedata.is_file():
            try:
                data = json.loads(idedata.read_text(encoding="utf-8"))
                for img in data.get("extra", {}).get("flash_images", []):
                    path_str = img.get("path", "")
                    if Path(path_str).name == "boot_app0.bin" and Path(path_str).is_file():
                        return Path(path_str).resolve()
            except Exception:
                pass

    # 2. Search PlatformIO core directories (works on Windows dev & Linux CI runners).
    core_candidates: list[Path] = []
    env_core = os.environ.get("PLATFORMIO_CORE_DIR")
    if env_core:
        core_candidates.append(Path(os.path.expanduser(env_core)))
    ini_core = read_pio_core_dir(root)
    if ini_core is not None:
        core_candidates.append(ini_core)

    # If invoked via PlatformIO's own penv Python (<core_dir>/penv/[Scripts|bin]/python),
    # walk up parents to catch custom core_dir locations automatically.
    exe_path = Path(sys.executable).resolve()
    for parent in exe_path.parents:
        if (parent / "packages").is_dir():
            core_candidates.append(parent)
            break

    home = Path.home()
    core_candidates.append(home / ".platformio-pioarduino")
    core_candidates.append(home / ".platformio")

    seen: set[Path] = set()
    for core in core_candidates:
        try:
            resolved_core = core.resolve()
        except Exception:
            continue
        if resolved_core in seen:
            continue
        seen.add(resolved_core)
        pkgs = resolved_core / "packages"
        if not pkgs.is_dir():
            continue
        exact = pkgs / "framework-arduinoespressif32" / "tools" / "partitions" / "boot_app0.bin"
        if exact.is_file():
            return exact.resolve()
        for pkg_dir in sorted(pkgs.glob("framework-arduinoespressif32*")):
            cand = pkg_dir / "tools" / "partitions" / "boot_app0.bin"
            if cand.is_file():
                return cand.resolve()

    raise FileNotFoundError(
        "Could not locate boot_app0.bin in PlatformIO packages "
        "(expected <core_dir>/packages/framework-arduinoespressif32*/tools/partitions/boot_app0.bin). "
        "Pass --boot-app0 <path> or set PLATFORMIO_CORE_DIR."
    )


def parse_partition_table(data: bytes) -> dict[str, dict[str, int]]:
    """Parse an ESP-IDF binary partition table (32-byte entries)."""
    partitions: dict[str, dict[str, int]] = {}
    for pos in range(0, len(data) - PARTITION_ENTRY_SIZE + 1, PARTITION_ENTRY_SIZE):
        chunk = data[pos : pos + PARTITION_ENTRY_SIZE]
        magic, ptype, subtype, offset, size, label_raw, flags = struct.unpack(
            PARTITION_ENTRY_FMT, chunk
        )
        if magic == 0xFFFF or magic == 0xEBEB:  # end marker or MD5 checksum block
            break
        if magic != PARTITION_MAGIC:
            raise ValueError(
                f"Invalid partition table entry magic 0x{magic:04x} at byte offset {pos}"
            )
        label = label_raw.split(b"\x00", 1)[0].decode("ascii", errors="replace")
        partitions[label] = {
            "type": ptype,
            "subtype": subtype,
            "offset": offset,
            "size": size,
            "flags": flags,
        }
    return partitions


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> tuple[int, str]:
    h = hashlib.sha256()
    size = 0
    with path.open("rb") as f:
        while True:
            chunk = f.read(65536)
            if not chunk:
                break
            h.update(chunk)
            size += len(chunk)
    return size, h.hexdigest()


def validate_safe_rel_path(rel_path: str) -> None:
    if not rel_path or rel_path.startswith("/") or "\\" in rel_path or ".." in rel_path.split("/"):
        raise ValueError(f"Unsafe manifest part path: {rel_path!r}")
    if ":" in rel_path:
        raise ValueError(f"Manifest part path must be relative, got: {rel_path!r}")


def validate_parts_layout(
    variant_id: str,
    parts: list[dict[str, Any]],
    partitions_bin: bytes,
    bootloader_bin: bytes,
    firmware_bin: bytes,
) -> None:
    """Strictly verify ESP32-S3 headers, partition bounds, non-overlap, and NVS safety."""
    if not bootloader_bin or bootloader_bin[0] != ESP_IMAGE_MAGIC:
        raise ValueError(f"[{variant_id}] bootloader.bin missing ESP image magic 0xE9")
    if not firmware_bin or firmware_bin[0] != ESP_IMAGE_MAGIC:
        raise ValueError(f"[{variant_id}] firmware.bin missing ESP image magic 0xE9")

    pt = parse_partition_table(partitions_bin)
    nvs = pt.get("nvs")
    if not nvs or nvs["offset"] != NVS_START or nvs["size"] != (NVS_END - NVS_START):
        raise ValueError(
            f"[{variant_id}] Unexpected NVS partition in partitions.bin: {nvs!r} "
            f"(expected offset=0x{NVS_START:x}, size=0x{NVS_END - NVS_START:x})"
        )
    otadata = pt.get("otadata")
    if not otadata or otadata["offset"] != BOOT_APP0_OFFSET:
        raise ValueError(
            f"[{variant_id}] Unexpected otadata partition in partitions.bin: {otadata!r} "
            f"(expected offset=0x{BOOT_APP0_OFFSET:x})"
        )
    app0 = pt.get("app0")
    if not app0 or app0["offset"] != APP0_OFFSET:
        raise ValueError(
            f"[{variant_id}] Unexpected app0 partition in partitions.bin: {app0!r} "
            f"(expected offset=0x{APP0_OFFSET:x})"
        )

    ordered = sorted(parts, key=lambda p: p["offset"])
    prev_end = 0
    for part in ordered:
        rel_path = part["path"]
        validate_safe_rel_path(rel_path)
        offset = int(part["offset"])
        size = int(part["size"])
        end = offset + size
        if offset < 0 or size <= 0:
            raise ValueError(f"[{variant_id}] Invalid part bounds for {rel_path}: offset={offset}, size={size}")
        if offset < prev_end:
            raise ValueError(
                f"[{variant_id}] Overlapping flash regions at {rel_path}: "
                f"offset 0x{offset:x} < previous end 0x{prev_end:x}"
            )
        # CRITICAL NVS SAFETY: no exported region may ever intersect 0x9000..0xdfff.
        if not (end <= NVS_START or offset >= NVS_END):
            raise ValueError(
                f"[{variant_id}] NVS SAFETY VIOLATION: {rel_path} "
                f"(0x{offset:x}..0x{end:x}) overlaps NVS (0x{NVS_START:x}..0x{NVS_END:x})"
            )
        prev_end = end

    # Exact partition size ceilings.
    part_by_name = {Path(p["path"]).name: p for p in parts}
    if part_by_name["bootloader.bin"]["offset"] + part_by_name["bootloader.bin"]["size"] > PARTITIONS_OFFSET:
        raise ValueError(f"[{variant_id}] bootloader.bin overflows into partition table at 0x{PARTITIONS_OFFSET:x}")
    if part_by_name["partitions.bin"]["offset"] + part_by_name["partitions.bin"]["size"] > NVS_START:
        raise ValueError(f"[{variant_id}] partitions.bin overflows into NVS at 0x{NVS_START:x}")
    if part_by_name["boot_app0.bin"]["size"] > otadata["size"]:
        raise ValueError(
            f"[{variant_id}] boot_app0.bin ({part_by_name['boot_app0.bin']['size']} B) "
            f"exceeds otadata partition ({otadata['size']} B)"
        )
    if part_by_name["firmware.bin"]["size"] > app0["size"]:
        raise ValueError(
            f"[{variant_id}] firmware.bin ({part_by_name['firmware.bin']['size']} B) "
            f"exceeds app0 partition ({app0['size']} B)"
        )


def export_firmware(
    out_dir: Path,
    pio_dir: Path,
    commit: str,
    version: str,
    boot_app0_path: Path,
) -> dict[str, Any]:
    out_dir.mkdir(parents=True, exist_ok=True)
    boot_app0_bytes = boot_app0_path.read_bytes()
    if len(boot_app0_bytes) != 8192:
        raise ValueError(
            f"Unexpected boot_app0.bin size: {len(boot_app0_bytes)} bytes (expected 8192) at {boot_app0_path}"
        )

    manifest_variants: list[dict[str, Any]] = []

    for spec in VARIANTS:
        vid = spec["id"]
        env_name = spec["env"]
        env_build = pio_dir / env_name
        if not env_build.is_dir():
            raise FileNotFoundError(
                f"Build directory missing for env '{env_name}': {env_build}. "
                f"Run: pio run -e {env_name}"
            )

        src_files: list[tuple[str, int, Path]] = [
            ("bootloader.bin", BOOTLOADER_OFFSET, env_build / "bootloader.bin"),
            ("partitions.bin", PARTITIONS_OFFSET, env_build / "partitions.bin"),
            ("boot_app0.bin", BOOT_APP0_OFFSET, boot_app0_path),
            ("firmware.bin", APP0_OFFSET, env_build / "firmware.bin"),
        ]

        variant_dir = out_dir / vid
        if variant_dir.exists():
            shutil.rmtree(variant_dir)
        variant_dir.mkdir(parents=True, exist_ok=True)

        raw_blobs: dict[str, bytes] = {}
        parts: list[dict[str, Any]] = []

        for filename, offset, src in src_files:
            if not src.is_file():
                raise FileNotFoundError(f"Required firmware binary missing for '{env_name}': {src}")
            data = src.read_bytes()
            raw_blobs[filename] = data
            digest = sha256_bytes(data)

            dst = variant_dir / filename
            dst.write_bytes(data)
            written_size, written_sha = sha256_file(dst)
            if written_size != len(data) or written_sha != digest:
                raise IOError(f"Verification mismatch after writing {dst}")

            rel_path = f"{vid}/{filename}"
            parts.append(
                {
                    "path": rel_path,
                    "offset": offset,
                    "size": len(data),
                    "sha256": digest,
                }
            )

        validate_parts_layout(
            variant_id=vid,
            parts=parts,
            partitions_bin=raw_blobs["partitions.bin"],
            bootloader_bin=raw_blobs["bootloader.bin"],
            firmware_bin=raw_blobs["firmware.bin"],
        )

        manifest_variants.append(
            {
                "id": vid,
                "env": env_name,
                "name": spec["name"],
                "description": spec["description"],
                "parts": parts,
            }
        )

    manifest: dict[str, Any] = {
        "schema": SCHEMA_VERSION,
        "chipFamily": CHIP_FAMILY,
        "version": version,
        "commit": commit,
        "builtAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "flashMode": FLASH_MODE,
        "flashFreq": FLASH_FREQ,
        "flashSize": FLASH_SIZE,
        "variants": manifest_variants,
    }

    manifest_path = out_dir / "manifest.json"
    manifest_path.write_text(
        json.dumps(manifest, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    return manifest


def parse_args(argv: list[str]) -> argparse.Namespace:
    root = repo_root()
    parser = argparse.ArgumentParser(
        description="Export BrewDial ESP32-S3 WebRTC firmware variants for the one-click browser flasher."
    )
    parser.add_argument(
        "--out",
        required=True,
        type=Path,
        help="Output directory for manifest.json and <variant>/*.bin files.",
    )
    parser.add_argument(
        "--pio-dir",
        default=root / ".pio" / "build",
        type=Path,
        help="PlatformIO build directory (default: .pio/build).",
    )
    parser.add_argument(
        "--commit",
        default=None,
        help="Short git commit SHA to record in manifest.json (default: git rev-parse --short HEAD).",
    )
    parser.add_argument(
        "--version",
        default=None,
        help="Firmware version string (default: kFwVersion from boards/webrtc/webrtc_bridge.cpp).",
    )
    parser.add_argument(
        "--boot-app0",
        default=None,
        type=Path,
        help="Explicit path to boot_app0.bin (default: auto-detected from PlatformIO packages).",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    root = repo_root()
    pio_dir = args.pio_dir.resolve()
    out_dir = args.out.resolve()
    commit = args.commit or detect_commit(root)
    version = args.version or detect_version(root)

    boot_app0 = find_boot_app0(
        root=root,
        pio_dir=pio_dir,
        env_names=[v["env"] for v in VARIANTS],
        explicit=args.boot_app0,
    )
    manifest = export_firmware(
        out_dir=out_dir,
        pio_dir=pio_dir,
        commit=commit,
        version=version,
        boot_app0_path=boot_app0,
    )

    print(
        f"Exported {len(manifest['variants'])} BrewDial {manifest['chipFamily']} variants "
        f"(v{manifest['version']} @ {manifest['commit']}) -> {out_dir}"
    )
    print(f"  boot_app0.bin: {boot_app0}")
    for v in manifest["variants"]:
        total_kb = sum(p["size"] for p in v["parts"]) / 1024.0
        offsets = ", ".join(f"0x{p['offset']:x}" for p in v["parts"])
        print(f"  - {v['id']:8s} ({v['env']}): {len(v['parts'])} parts ({offsets}), {total_kb:.1f} KiB")
    return 0


if __name__ == "__main__":
    sys.exit(main())
