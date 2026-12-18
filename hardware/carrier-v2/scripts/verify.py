"""Read-only verification gate for BrewDial Carrier Rev 2. Never writes to the board or schematic.

  & "C:\\Program Files\\KiCad\\10.0\\bin\\python.exe" scripts\\verify.py

Checks:
  1. Footprints against component datasheets (DevKitC-1 25.4 mm rows, G2RL relays, HLK-5M12,
     Schurter fuse holders, Metz/KF128-7.5 terminal blocks, E-Switch R1966 7.0 mm PC-pin rocker).
  2. Mains copper widths (>= 4.0 mm trunks for L_IN, L_SW, L_RELAY, PE; >= 1.9 mm HEAT_H/COOL_H;
     >= 1.0 mm N, L_PSU), locked tracks, zero vias/zones, MAINS net class & isolation rules.
  3. ESP32-S3 antenna keep-out covering module end + 3 mm on both copper layers.
  4. JLCPCB 100 x 100 mm 2-layer tier, drill-to-edge >= 0.5 mm, pad-to-edge >= 0.3 mm.
  5. Loaded head supply voltage at J2 pin 1 (+5V_HEAD) from both Mains (HLK-5M12 -> TPS562200 ->
     TPS2116 -> AP22804AW5) and Carrier USB-C (J10 -> TPS2116 -> AP22804AW5).
  6. KiCad ERC (--severity-all) and DRC (--severity-all --schematic-parity): 0 violations,
     0 unconnected items, 0 schematic parity issues.
"""
import json
import math
import os
import re
import subprocess
import sys
import tempfile

import pcbnew

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
PCB = os.path.join(ROOT, "brewdial-carrier-v2.kicad_pcb")
SCH = os.path.join(ROOT, "brewdial-carrier-v2.kicad_sch")
PRO = os.path.join(ROOT, "brewdial-carrier-v2.kicad_pro")
DRU = os.path.join(ROOT, "brewdial-carrier-v2.kicad_dru")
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
    "K": ("Omron G2RL-1A-E-DC12 relay", {"A1": [(0, 0)], "A2": [(7.5, 0)], "13": [(0, 20), (7.5, 20)],
                                         "14": [(0, 25), (7.5, 25)]}, 1.3),
    "PS1": ("Hi-Link HLK-5M12", {"1": (0, 0), "2": (0, 6.0), "3": (33.6, -6.0), "4": (33.6, 12.0)}, 1.0),
    "F1": ("Schurter 0031.8201 fuse holder", {"1": (0, 0), "2": (22.5, 0), "": (11.25, 0)}, None),
    "F2": ("Schurter 0031.8201 fuse holder", {"1": (0, 0), "2": (22.5, 0), "": (11.25, 0)}, None),
    "J1": ("7.5 mm mains terminal block", {"1": (0, 0), "2": (7.5, 0), "3": (15.0, 0)}, 1.4),
    "J7": ("7.5 mm mains terminal block", {"1": (0, 0), "2": (7.5, 0), "3": (15.0, 0)}, 1.4),
    "J8": ("7.5 mm mains terminal block", {"1": (0, 0), "2": (7.5, 0), "3": (15.0, 0)}, 1.4),
    "SW1": ("E-Switch R1966 15A 125VAC PC-Pin rocker (7.0 mm pitch)", {"1": (0, 0), "2": (0, 7.0)}, 2.2),
}
FUSE_DRILLS = {"1": 1.3, "2": 1.3, "": 2.7}

MAINS_MIN_WIDTH = {
    "/L_IN": 4.0,
    "/L_SW": 4.0,
    "/L_RELAY": 4.0,
    "/PE": 4.0,
    "/HEAT_H": 1.9,
    "/COOL_H": 1.9,
    "/N": 1.0,
    "/L_PSU": 1.0,
}

DRU_RULES = {
    "mains_to_lv": 6.0,
    "mains_board_edge": 3.0,
    "mains_npth_hole": 1.0,
    "mains_relay_contact_pins": 2.9,
    "gnd_npth_hole": 0.5,
}

JLC_MAX = (100.0, 100.0)
JLC_HOLE_TO_EDGE = 0.5
JLC_COPPER_TO_EDGE = 0.3

ANTENNA = [(0.7, -12.0, 24.7, -1.12), (1.7, -1.12, 23.64, 3.88)]

# Rev 2 active power-path impedances (from TI TPS562200, TI TPS2116, Diodes AP22804AW5 datasheets):
#   TPS562200 buck: VREF = 0.765 V +-1.5%, R15=56k/R16=10k -> 5.05 V typ, 4.97 V worst-case low
#   TPS2116 power MUX: RDS(on) = 35 mOhm typ, 55 mOhm worst
#   AP22804AW5 eFuse:  RDS(on) = 50 mOhm typ, 85 mOhm worst
HEAD_SOURCES_V2 = {
    "/+5V_BUCK": ("Mains -> HLK-5M12 -> TPS562200 buck (5.05 V)", 5.05, 4.97),
    "/+5V_USB": ("Carrier USB-C J10 (5.00 V bench, 4.75 V USB min)", 5.00, 4.75),
}
ACTIVE_RON = {
    "U4": (0.035, 0.055),  # TPS2116DRL
    "U5": (0.050, 0.085),  # AP22804AW5
}
HEADS = {
    "Waveshare AMOLED 1.75 (typ 300 mA)": (4.65, 0.30),
    "Waveshare AMOLED 1.75 (peak 450 mA)": (4.65, 0.45),
}


def rel(fp, pad, origin):
    dx, dy = mm(pad.GetX() - origin.GetX()), mm(pad.GetY() - origin.GetY())
    a = math.radians(fp.GetOrientationDegrees())
    return (dx * math.cos(a) - dy * math.sin(a), dx * math.sin(a) + dy * math.cos(a))


def check_footprints(board):
    print("\nFootprints against datasheets")
    fps = {f.GetReference(): f for f in board.GetFootprints()}
    for key, (desc, want, drill) in FOOTPRINTS.items():
        refs = [r for r in sorted(fps) if (r == key or (len(key) == 1 and r[0] == key and r[1:].isdigit()))]
        check(bool(refs), "%s present (%s)" % (key, desc))
        for ref in refs:
            fp = fps[ref]
            pads = {}
            for p in fp.Pads():
                pads.setdefault(p.GetNumber(), []).append(p)
            first = next(iter(want))
            o = pads[first][0]
            bad = []
            for num, spots in want.items():
                spots = spots if isinstance(spots, list) else [spots]
                found = [rel(fp, p, o) for p in pads.get(num, [])]
                for x, y in spots:
                    if not any(abs(fx - x) < TOL and abs(fy - y) < TOL for fx, fy in found):
                        bad.append("pad %s want (%.2f, %.2f) got %s" % (
                            num or "NPTH", x, y, ", ".join("(%.2f, %.2f)" % f for f in found) or "none"))
                if len(found) != len(spots):
                    bad.append("pad %s: %d holes, want %d" % (num or "NPTH", len(found), len(spots)))
                for p in pads.get(num, []):
                    d = FUSE_DRILLS[num] if drill is None else drill
                    if abs(mm(p.GetDrillSizeX()) - d) > TOL:
                        bad.append("pad %s drill %.2f, want %.2f" % (num or "NPTH", mm(p.GetDrillSizeX()), d))
            extra = set(pads) - set(want)
            if extra:
                bad.append("unexpected pads %s" % sorted(extra))
            more = " (+%d more)" % (len(bad) - 3) if len(bad) > 3 else ""
            check(not bad, "%s %s%s" % (ref, desc, (": " + "; ".join(bad[:3]) + more) if bad else ""))


def check_mains(board):
    print("\nMains copper")
    tracks = list(board.GetTracks())
    for net, wmin in MAINS_MIN_WIDTH.items():
        segs = [t for t in tracks if t.GetNetname() == net and t.Type() == pcbnew.PCB_TRACE_T]
        vias = [t for t in tracks if t.GetNetname() == net and t.Type() == pcbnew.PCB_VIA_T]
        zones = [z for z in board.Zones() if z.GetNetname() == net]
        if not segs:
            check(False, "%s has tracks" % net)
            continue
        narrow = min(mm(t.GetWidth()) for t in segs)
        unlocked = sum(not t.IsLocked() for t in segs)
        check(narrow >= wmin - TOL, "%s narrowest %.1f mm (min %.1f)" % (net, narrow, wmin))
        check(not vias and not zones, "%s no vias or zones (%d vias, %d zones)" % (net, len(vias), len(zones)))
        check(unlocked == 0, "%s all %d tracks locked%s" % (net, len(segs), " (%d not)" % unlocked if unlocked else ""))

    print("\nIsolation rules")
    text = open(DRU, encoding="utf-8").read()
    for name, want in DRU_RULES.items():
        m = re.search(r'\(rule "%s".*?\(min ([\d.]+)mm\)' % name, text, re.S)
        check(bool(m) and float(m.group(1)) >= want - TOL,
              "rule %s >= %.1f mm (%s)" % (name, want, m.group(1) + " mm" if m else "missing"))
    pro = json.load(open(PRO, encoding="utf-8"))["net_settings"]
    patterns = {p["pattern"] for p in pro.get("netclass_patterns", []) if p["netclass"] == "MAINS"}
    missing = set(MAINS_MIN_WIDTH) - patterns
    check(not missing, "every mains net is in the MAINS class%s" % (": missing %s" % sorted(missing) if missing else ""))
    rule_areas = {z.GetZoneName(): z for z in board.Zones() if z.GetIsRuleArea()}
    z = rule_areas.get("MAINS_LV_ISOLATION")
    check(z is not None and z.GetDoNotAllowTracks() and z.GetDoNotAllowZoneFills() and z.GetDoNotAllowVias(),
          "MAINS_LV_ISOLATION keep-out blocks tracks, vias and pours")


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
    for x1, y1, x2, y2 in ANTENNA:
        for cx, cy in [(x1, y1), (x2, y1), (x1, y2), (x2, y2), ((x1 + x2) / 2, (y1 + y2) / 2)]:
            bx = cx * math.cos(a) + cy * math.sin(a)
            by = -cx * math.sin(a) + cy * math.cos(a)
            pt = pcbnew.VECTOR2I(int(o.GetX() + pcbnew.FromMM(bx)), int(o.GetY() + pcbnew.FromMM(by)))
            if not z.Outline().Contains(pt, -1, pcbnew.FromMM(0.05)):
                missed.append("(%.1f, %.1f)" % (cx, cy))
    check(not missed, "keep-out covers the module end of U1 (module + 3 mm)%s" % (
        ": misses " + ", ".join(missed) if missed else ""))


def check_head_supply(board):
    print("\nHead supply (J2 pin 1 — Rev 2 active path U3/U4/U5)")
    fps = {f.GetReference(): f for f in board.GetFootprints()}
    check("U3" in fps and "U4" in fps and "U5" in fps, "U3 (TPS562200), U4 (TPS2116), U5 (AP22804AW5) present")
    r_typ = ACTIVE_RON["U4"][0] + ACTIVE_RON["U5"][0]
    r_wst = ACTIVE_RON["U4"][1] + ACTIVE_RON["U5"][1]
    for src, (label, v_typ, v_low) in HEAD_SOURCES_V2.items():
        check(board.FindNet(src) is not None, "source net %s exists" % src)
        for head, (v_min, amps) in HEADS.items():
            vt = v_typ - r_typ * amps
            vw = v_low - r_wst * amps
            check(vw >= v_min, "%s from %s: %.2f V typ, %.2f V worst, needs %.2f V at %.2f A" % (
                head, label, vt, vw, v_min, amps))


def seg_dist(px, py, ax, ay, bx, by):
    dx, dy = bx - ax, by - ay
    t = 0 if dx == dy == 0 else max(0, min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
    return math.hypot(px - ax - t * dx, py - ay - t * dy)


def check_fab(board):
    print("\nJLCPCB")
    outlines = pcbnew.SHAPE_POLY_SET()
    board.GetBoardPolygonOutlines(outlines, False)
    bb = outlines.BBox()
    w, h = mm(bb.GetWidth()), mm(bb.GetHeight())
    check(w <= JLC_MAX[0] + TOL and h <= JLC_MAX[1] + TOL, "outline %.2f x %.2f mm fits %d x %d" % (w, h, *JLC_MAX))
    check(board.GetCopperLayerCount() == 2, "2 copper layers (%d)" % board.GetCopperLayerCount())
    edges = []
    for i in range(outlines.OutlineCount()):
        for chain in [outlines.Outline(i)] + [outlines.Hole(i, j) for j in range(outlines.HoleCount(i))]:
            n = chain.PointCount()
            for k in range(n):
                a, b_ = chain.CPoint(k), chain.CPoint((k + 1) % n)
                edges.append((mm(a.x), mm(a.y), mm(b_.x), mm(b_.y)))

    def edge_dist(x, y):
        return min(seg_dist(x, y, *e) for e in edges)

    worst_hole = worst_cu = (1e9, "")
    for fp in board.GetFootprints():
        for p in fp.Pads():
            x, y = mm(p.GetX()), mm(p.GetY())
            d = edge_dist(x, y)
            if p.GetDrillSizeX() > 0 and fp.GetReference()[0] != "H":
                hole = d - mm(p.GetDrillSizeX()) / 2
                if hole < worst_hole[0]:
                    worst_hole = (hole, "%s pad %s" % (fp.GetReference(), p.GetNumber()))
            if p.GetAttribute() != pcbnew.PAD_ATTRIB_NPTH:
                cu = d - mm(max(p.GetSizeX(), p.GetSizeY())) / 2
                if cu < worst_cu[0]:
                    worst_cu = (cu, "%s pad %s" % (fp.GetReference(), p.GetNumber()))
    check(worst_hole[0] >= JLC_HOLE_TO_EDGE, "closest hole to edge %.2f mm, %s (min %.1f)" % (*worst_hole, JLC_HOLE_TO_EDGE))
    check(worst_cu[0] >= JLC_COPPER_TO_EDGE, "closest pad copper to edge %.2f mm, %s (min %.1f)" % (*worst_cu, JLC_COPPER_TO_EDGE))


def run_cli(kind):
    out = os.path.join(tempfile.mkdtemp(), kind + ".json")
    if kind == "erc":
        args = [CLI, "sch", "erc", "--severity-all", "--format", "json", "-o", out, SCH]
    else:
        args = [CLI, "pcb", "drc", "--severity-all", "--schematic-parity", "--format", "json", "-o", out, PCB]
    subprocess.run(args, capture_output=True, check=False)
    with open(out, encoding="utf-8") as f:
        return json.load(f)


def check_kicad():
    print("\nKiCad ERC / DRC")
    erc = run_cli("erc")
    n = sum(len(s.get("violations", [])) for s in erc.get("sheets", []))
    check(n == 0, "ERC: %d violations" % n)
    for s in erc.get("sheets", []):
        for v in s.get("violations", [])[:5]:
            print("          %s" % v.get("description", v))
    drc = run_cli("drc")
    for key, label in (("violations", "DRC violations"), ("unconnected_items", "unconnected items"),
                       ("schematic_parity", "schematic parity issues")):
        n = len(drc.get(key, []))
        check(n == 0, "DRC: %d %s" % (n, label))
        for v in drc.get(key, [])[:5]:
            print("          %s" % v.get("description", v))


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    board = pcbnew.LoadBoard(args[0] if args else PCB)
    check_footprints(board)
    check_mains(board)
    check_antenna(board)
    check_fab(board)
    check_head_supply(board)
    if "--no-kicad" not in sys.argv:
        check_kicad()
    print("\n%s" % ("All checks passed." if not failures else "%d check(s) FAILED." % len(failures)))
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
