"""JLCPCB SMT assembly files for BrewDial Carrier LV SMD parts (through-hole parts are hand-soldered).

  & "C:\\Program Files\\KiCad\\10.0\\bin\\python.exe" scripts\\jlc_assembly.py brewdial-carrier-lv.kicad_pcb

Writes exports/fab/jlc-bom.csv and exports/fab/jlc-cpl.csv.
Check the placement preview on JLCPCB upload: verify pin-1 orientation on U3 (SOT-23-6),
U4 (SOT-583-8), U5 (SOT-23-5), and J10 (USB4105).
"""
import csv
import os
import sys

import pcbnew

# Reference -> (LCSC part, JLCPCB library tier)
LCSC = {
    "C1":   ("C49678",   "basic"),     # 100nF 0805 X7R 50V, Yageo
    "C2":   ("C12891",   "basic"),     # 22uF 1206 X5R 25V, Samsung CL31A226KAHNNNE (buck VIN bulk)
    "C3":   ("C12891",   "basic"),     # 22uF 1206 X5R 25V, Samsung CL31A226KAHNNNE (buck VOUT bulk)
    "C4":   ("C49678",   "basic"),     # 100nF 0805 X7R 50V (buck VBST bootstrap)
    "C5":   ("C96123",   "basic"),     # 47uF 1206 X5R 10V, Samsung CL31A476MPHNNNE (J2 head bulk)
    "J10":  ("C3020560", "extended"),  # GCT USB4105-GF-A USB-C 16P receptacle
    "L1":   ("C354574",  "extended"),  # 4.7uH 4018 shielded power inductor (CKCS4018-4.7uH/M, 2.5A+)
    "LED1": ("C2297",    "basic"),     # Green 0805 (+5V power indicator)
    "LED2": ("C84256",   "basic"),     # Red 0805 (HEAT logic indicator)
    "LED3": ("C2296",    "basic"),     # Yellow 0805 (COOL logic indicator)
    "U3":   ("C90061",   "extended"),  # TI TPS562201DDCR / TPS562200DDCR SOT-23-6 2A sync buck
    "U4":   ("C3235557", "extended"),  # TI TPS2116DRLR SOT-583-8 priority ideal-diode power MUX
    "U5":   ("C3001659", "extended"),  # Diodes Inc. AP22804AW5-7 SOT-23-5 50mOhm eFuse w/ active RCB
}

# Verified JLCPCB pick-and-place corrections (dx_mm, dy_mm, drot_deg) relative to KiCad footprint origin/rotation.
# Verified visually in JLCPCB PCBA Viewer 2D/3D (2026-12-29).
CPL_OFFSET = {
    "J10": (-1.15, 0.0,   0.0),  # KiCad USB4105 origin is +1.15 mm right of EasyEDA/JLC C3020560 center
    "U3":  ( 0.0,  0.0, 180.0),  # SOT-23-6: JLC pin-1 is 180 deg from KiCad
    "U4":  ( 0.0,  0.0, 270.0),  # SOT-583-8: JLC pin-1 is 90 deg CW (-90 / +270) from KiCad
    "U5":  ( 0.0,  0.0, 270.0),  # SOT-23-5: JLC pin-1 is 90 deg CW (-90 / +270) from KiCad
}

# 0805 1% UNI-ROYAL resistors (all JLCPCB basic parts)
RES = {
    "22R":  "C17561",
    "1k":   "C17513",
    "4.7k": "C17673",
    "5.1k": "C27834",
    "10k":  "C17414",
    "56k":  "C17756",
}


def main(path):
    board = pcbnew.LoadBoard(path)
    out = os.path.join(os.path.dirname(os.path.abspath(path)), "exports", "fab")
    os.makedirs(out, exist_ok=True)
    rows, groups = [], {}
    ext_parts = set()
    for fp in sorted(board.GetFootprints(), key=lambda f: f.GetReference()):
        ref, val = fp.GetReference(), fp.GetValue()
        if not (fp.GetAttributes() & pcbnew.FP_SMD):
            continue
        if ref.startswith("R") and ref[1:].isdigit():
            part = RES[val]
        elif ref in LCSC:
            part, tier = LCSC[ref]
            if tier == "extended":
                ext_parts.add(part)
        else:
            continue  # bare test pads
        pos = fp.GetPosition()
        dx, dy, drot = CPL_OFFSET.get(ref, (0.0, 0.0, 0.0))
        rows.append((
            ref,
            "%.3f" % (pcbnew.ToMM(pos.x) + dx),
            "%.3f" % (-pcbnew.ToMM(pos.y) + dy),
            "Top" if not fp.IsFlipped() else "Bottom",
            "%.1f" % ((fp.GetOrientationDegrees() + drot) % 360),
        ))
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
    print("%d SMD parts in %d BOM lines (%d extended) -> %s" % (len(rows), len(groups), len(ext_parts), out))


if __name__ == "__main__":
    main(sys.argv[1])
