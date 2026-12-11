"""JLCPCB SMT assembly files for the SMD parts (through-hole parts are hand-soldered).

  python scripts/jlc_assembly.py brewdial-carrier.kicad_pcb     # writes exports/fab/jlc-bom.csv, jlc-cpl.csv

Coordinates are the footprint origins in the same frame as the Gerbers (absolute, mm, y up), which is what
JLCPCB's CPL upload expects. Check the placement preview on upload: JLCPCB's part models are sometimes
rotated against KiCad's (SOT-23, SOIC, the JST connector); fix a rotation there if a part looks turned.
"""
import csv
import os
import sys

import pcbnew

# value-group -> (LCSC part, JLCPCB library type at the time of writing, 2026-12)
LCSC = {
    "C1": ("C49678", "basic"),            # 100nF 0805 X7R, Yageo CC0805KRX7R9BB104
    "D1": ("C8678", "basic"), "D2": ("C8678", "basic"), "D3": ("C8678", "basic"),   # SS34 SMA, MDD
    "D4": ("C81598", "basic"), "D5": ("C81598", "basic"),                           # 1N4148W SOD-123
    "F3": ("C163512", "extended"),        # Littelfuse 1206L050YR, 500 mA hold PTC 1206
    "J6": ("C160404", "extended"),        # JST SM04B-SRSS-TB(LF)(SN), Qwiic, right angle
    "LED1": ("C2297", "basic"),           # green 0805, Kento KT-0805G
    "LED2": ("C84256", "basic"),          # red 0805, NationStar NCD0805R1
    "LED3": ("C84259", "check"),          # blue 0805, NationStar NCD0805B2
    "Q1": ("C20917", "basic"), "Q2": ("C20917", "basic"),                           # AO3400A SOT-23
    # U2 (MCP23008, optional expander) left off for v1: C92253 and C145701 were both out of stock at JLCPCB, 2026-12
}
RES = {"1k": "C17513", "100R": "C17408", "10k": "C17414", "4.7k": "C17673"}   # 0805 1% UNI-ROYAL, basic


def main(path):
    board = pcbnew.LoadBoard(path)
    out = os.path.join(os.path.dirname(os.path.abspath(path)), "exports", "fab")
    rows, groups = [], {}
    for fp in sorted(board.GetFootprints(), key=lambda f: f.GetReference()):
        ref, val = fp.GetReference(), fp.GetValue()
        if not (fp.GetAttributes() & pcbnew.FP_SMD):
            continue
        if ref.startswith("R") and ref[1:].isdigit():
            part = RES[val]
        elif ref in LCSC:
            part = LCSC[ref][0]
        else:
            continue                        # bare test pads and anything not for assembly
        pos = fp.GetPosition()
        rows.append((ref, "%.3f" % pcbnew.ToMM(pos.x), "%.3f" % -pcbnew.ToMM(pos.y),
                     "Top" if not fp.IsFlipped() else "Bottom", "%.1f" % (fp.GetOrientationDegrees() % 360)))
        key = (val, fp.GetFPID().GetLibItemName().wx_str(), part)
        groups.setdefault(key, []).append(ref)
    with open(os.path.join(out, "jlc-bom.csv"), "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["Comment", "Designator", "Footprint", "LCSC Part #"])
        for (val, foot, part), refs in sorted(groups.items(), key=lambda kv: kv[1][0]):
            w.writerow([val, ",".join(refs), foot, part])
    with open(os.path.join(out, "jlc-cpl.csv"), "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["Designator", "Mid X", "Mid Y", "Layer", "Rotation"])
        w.writerows(rows)
    print("%d SMD parts in %d lines -> %s" % (len(rows), len(groups), out))


if __name__ == "__main__":
    main(sys.argv[1])
