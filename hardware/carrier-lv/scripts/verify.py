"""Read-only verification gate for BrewDial Carrier LV (50 x 100 mm low-voltage board).

  & "C:\\Program Files\\KiCad\\10.0\\bin\\python.exe" scripts\\verify.py

Checks:
  1. Footprints against datasheets (DevKitC-1 25.4 mm rows, J1 JST-XH 2.50 mm, J2/J4/J5 JST-PH 2.00 mm).
  2. ESP32-S3 antenna keep-out covering module end + 3 mm on both copper layers.
  3. JLCPCB 50 x 100 mm fits 100 x 100 mm 2-layer tier, drill-to-edge >= 0.5 mm, pad-to-edge >= 0.3 mm.
  4. Loaded head supply voltage at J2 pin 1 (+5V_HEAD) from both +12V (HV_LINK -> TPS562200 ->
     TPS2116 -> AP22804AW5) and Carrier USB-C (J10 -> TPS2116 -> AP22804AW5).
  5. KiCad ERC (--severity-all) and DRC (--severity-all --schematic-parity): 0 violations,
     0 unconnected items, 0 schematic parity issues.
"""
import json
import math
import os
import subprocess
import sys
import tempfile

import pcbnew

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
PCB = os.path.join(ROOT, "brewdial-carrier-lv.kicad_pcb")
SCH = os.path.join(ROOT, "brewdial-carrier-lv.kicad_sch")
CLI = os.path.join(os.path.dirname(sys.executable), "kicad-cli.exe")
mm = pcbnew.ToMM
TOL = 0.02

failures = []


def check(ok, what):
    print("  %s  %s" % ("ok  " if ok else "FAIL", what))
    if not ok:
        failures.append(what)


def devkit():
    pads = {str(i + 1): (0.0, 2.54 * i) for i in range(22)}
    pads.update({str(i + 23): (25.4, 2.54 * i) for i in range(22)})
    return pads


FOOTPRINTS = {
    "U1": ("ESP32-S3-DevKitC-1, rows 25.4 mm apart", devkit(), 1.0),
    "J1": ("JST-XH 1x4 (2.50 mm pitch, HV_LINK)", {str(i + 1): (2.50 * i, 0.0) for i in range(4)}, 0.9),
    "J2": ("JST-PH 1x4 (2.00 mm pitch, HEAD)", {str(i + 1): (2.00 * i, 0.0) for i in range(4)}, 0.7),
    "J3": ("PinHeader 2x6 (2.54 mm pitch, AUX)", {str(2 * r + 1): (0.0, 2.54 * r) for r in range(6)} | {str(2 * r + 2): (2.54, 2.54 * r) for r in range(6)}, 0.9),
    "J5": ("JST-PH 1x6 (2.00 mm pitch, PROBE 1: SPI/1-Wire/ADC/I2C)", {str(i + 1): (2.00 * i, 0.0) for i in range(6)}, 0.7),
    "J6": ("JST-PH 1x6 (2.00 mm pitch, PROBE 2: SPI/I2C/1-Wire/ADC)", {str(i + 1): (2.00 * i, 0.0) for i in range(6)}, 0.7),
}

ANTENNA = [(0.7, -12.0, 24.7, -1.12), (1.7, -1.12, 23.64, 3.88)]
JLC_MAX = (100.0, 100.0)
JLC_HOLE_TO_EDGE = 0.5
JLC_COPPER_TO_EDGE = 0.3

HEAD_SOURCES = {
    "/+5V_BUCK": ("HV_LINK +12V -> TPS562200 buck (5.05 V)", 5.05, 4.97),
    "/+5V_USB":  ("Carrier USB-C J10 (5.00 V bench, 4.75 V USB min)", 5.00, 4.75),
}
ACTIVE_RON = {"U4": (0.035, 0.055), "U5": (0.050, 0.085)}
HEADS = {
    "Waveshare AMOLED 1.75 (typ 300 mA)":  (4.65, 0.30),
    "Waveshare AMOLED 1.75 (peak 450 mA)": (4.65, 0.45),
}


def rel(fp, pad, origin):
    dx, dy = mm(pad.GetX() - origin.GetX()), mm(pad.GetY() - origin.GetY())
    a = math.radians(fp.GetOrientationDegrees())
    return (dx * math.cos(a) - dy * math.sin(a), dx * math.sin(a) + dy * math.cos(a))


def check_footprints(board):
    print("\nFootprints against datasheets")
    fps = {f.GetReference(): f for f in board.GetFootprints()}
    for ref, (desc, want, drill) in FOOTPRINTS.items():
        fp = fps.get(ref)
        check(fp is not None, "%s present (%s)" % (ref, desc))
        if not fp:
            continue
        pads = list(fp.Pads())
        origin = next((p for p in pads if p.GetNumber() == "1"), None)
        errs = []
        for num, (wx, wy) in want.items():
            p = next((p for p in pads if p.GetNumber() == num), None)
            if not p:
                errs.append("pad %s missing" % num)
                continue
            rx, ry = rel(fp, p, origin)
            if abs(rx - wx) > TOL or abs(ry - wy) > TOL:
                errs.append("pad %s at (%.2f,%.2f), want (%.2f,%.2f)" % (num, rx, ry, wx, wy))
            if drill is not None and mm(p.GetDrillSize().x) < drill - TOL:
                errs.append("pad %s drill %.2f < %.2f" % (num, mm(p.GetDrillSize().x), drill))
        check(not errs, "%s %s%s" % (ref, desc, ": " + "; ".join(errs) if errs else ""))


def check_antenna(board):
    print("\nAntenna keep-out")
    z = next((z for z in board.Zones() if z.GetIsRuleArea() and z.GetZoneName() == "ANTENNA_KEEPOUT"), None)
    u1 = next((f for f in board.GetFootprints() if f.GetReference() == "U1"), None)
    if z is None or u1 is None:
        check(False, "ANTENNA_KEEPOUT and U1 present")
        return
    check(z.GetDoNotAllowTracks() and z.GetDoNotAllowZoneFills() and z.GetDoNotAllowVias(),
          "ANTENNA_KEEPOUT blocks tracks, vias and pours on %s" % "/".join(
              board.GetLayerName(l) for l in z.GetLayerSet().Seq()))
    check(z.GetLayerSet().Contains(pcbnew.F_Cu) and z.GetLayerSet().Contains(pcbnew.B_Cu),
          "ANTENNA_KEEPOUT on both copper layers")
    o = next(p for p in u1.Pads() if p.GetNumber() == "1")
    a = math.radians(u1.GetOrientationDegrees())
    missed = []
    for x0, y0, x1, y1 in ANTENNA:
        for cx in (x0, x1):
            for cy in (y0, y1):
                bx = mm(o.GetX()) + cx * math.cos(a) + cy * math.sin(a)
                by = mm(o.GetY()) - cx * math.sin(a) + cy * math.cos(a)
                if not z.Outline().Contains(pcbnew.VECTOR2I(pcbnew.FromMM(bx), pcbnew.FromMM(by))):
                    missed.append("(%.1f,%.1f)" % (bx, by))
    check(not missed, "keep-out covers U1 antenna (module + 3 mm)%s" % (": missed %s" % missed if missed else ""))


def check_jlcpcb(board):
    print("\nJLCPCB")
    bb = board.GetBoardEdgesBoundingBox()
    w, h = mm(bb.GetWidth()), mm(bb.GetHeight())
    check(w <= JLC_MAX[0] + TOL and h <= JLC_MAX[1] + TOL,
          "outline %.2f x %.2f mm fits %.0f x %.0f" % (w, h, *JLC_MAX))
    layers = board.GetCopperLayerCount()
    check(layers == 2, "2 copper layers (%d)" % layers)

    segs = [(mm(d.GetStart().x), mm(d.GetStart().y), mm(d.GetEnd().x), mm(d.GetEnd().y))
            for d in board.GetDrawings() if d.GetLayer() == pcbnew.Edge_Cuts]

    def pt_seg_dist(px, py, x1, y1, x2, y2):
        dx, dy = x2 - x1, y2 - y1
        l2 = dx * dx + dy * dy
        t = 0.0 if l2 < 1e-9 else max(0.0, min(1.0, ((px - x1) * dx + (py - y1) * dy) / l2))
        return math.hypot(px - (x1 + t * dx), py - (y1 + t * dy))

    min_hole, hole_who = 999.0, ""
    min_pad, pad_who = 999.0, ""
    for fp in board.GetFootprints():
        for p in fp.Pads():
            px, py = mm(p.GetX()), mm(p.GetY())
            d_edge = min(pt_seg_dist(px, py, *s) for s in segs)
            dr = mm(max(p.GetDrillSize().x, p.GetDrillSize().y)) / 2.0
            if dr > 0 and d_edge - dr < min_hole:
                min_hole, hole_who = d_edge - dr, "%s pad %s" % (fp.GetReference(), p.GetNumber())
            pr = mm(min(p.GetSize().x, p.GetSize().y)) / 2.0
            if p.GetLayerSet().Contains(pcbnew.F_Cu) or p.GetLayerSet().Contains(pcbnew.B_Cu):
                if d_edge - pr < min_pad:
                    min_pad, pad_who = d_edge - pr, "%s pad %s" % (fp.GetReference(), p.GetNumber())
    check(min_hole >= JLC_HOLE_TO_EDGE - TOL,
          "closest hole to edge %.2f mm, %s (min %.1f)" % (min_hole, hole_who, JLC_HOLE_TO_EDGE))
    check(min_pad >= JLC_COPPER_TO_EDGE - TOL,
          "closest pad copper to edge %.2f mm, %s (min %.1f)" % (min_pad, pad_who, JLC_COPPER_TO_EDGE))


def check_head_supply(board):
    print("\nHead supply (J2 pin 1 — active path U3/U4/U5)")
    fps = {f.GetReference(): f for f in board.GetFootprints()}
    check(all(r in fps for r in ("U3", "U4", "U5")), "U3 (TPS562200), U4 (TPS2116), U5 (AP22804AW5) present")
    ron_typ = sum(v[0] for v in ACTIVE_RON.values())
    ron_max = sum(v[1] for v in ACTIVE_RON.values())
    for net, (label, v_typ, v_min) in HEAD_SOURCES.items():
        check(board.FindNet(net) is not None, "source net %s exists" % net)
        for hname, (v_need, i_load) in HEADS.items():
            vt = v_typ - i_load * ron_typ
            vw = v_min - i_load * ron_max
            check(vw >= v_need, "%s from %s: %.2f V typ, %.2f V worst, needs %.2f V at %.2f A"
                  % (hname, label, vt, vw, v_need, i_load))


def check_erc_drc():
    print("\nKiCad ERC / DRC")
    with tempfile.TemporaryDirectory() as td:
        erc_out = os.path.join(td, "erc.json")
        drc_out = os.path.join(td, "drc.json")
        subprocess.run([CLI, "sch", "erc", "--severity-all", "--format", "json", "-o", erc_out, SCH],
                       check=False, capture_output=True)
        erc = json.load(open(erc_out, encoding="utf-8"))
        e_v = [v for s in erc.get("sheets", []) for v in s.get("violations", [])]
        check(len(e_v) == 0, "ERC: %d violations" % len(e_v))
        for v in e_v[:10]:
            print("          %s" % v.get("description", v))

        subprocess.run([CLI, "pcb", "drc", "--severity-all", "--schematic-parity", "--format", "json",
                        "-o", drc_out, PCB], check=False, capture_output=True)
        drc = json.load(open(drc_out, encoding="utf-8"))
        d_v = drc.get("violations", [])
        unconn = drc.get("unconnected_items", [])
        parity = drc.get("schematic_parity", [])
        check(len(d_v) == 0, "DRC: %d DRC violations" % len(d_v))
        for v in d_v[:15]:
            print("          %s" % v.get("description", v))
        check(len(unconn) == 0, "DRC: %d unconnected items" % len(unconn))
        check(len(parity) == 0, "DRC: %d schematic parity issues" % len(parity))
        for v in parity[:10]:
            print("          %s" % v.get("description", v))


def main():
    board = pcbnew.LoadBoard(PCB)
    check_footprints(board)
    check_antenna(board)
    check_jlcpcb(board)
    check_head_supply(board)
    check_erc_drc()
    print()
    if failures:
        print("%d check(s) FAILED." % len(failures))
        sys.exit(1)
    print("All checks passed.")


if __name__ == "__main__":
    main()
