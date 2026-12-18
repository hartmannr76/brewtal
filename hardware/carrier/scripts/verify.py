"""Read-only checks to run before ordering. Never writes to the board or the schematic.

  & "C:\Program Files\KiCad\10.0\bin\python.exe" scripts\verify.py
  ... scripts\verify.py --no-kicad some-other.kicad_pcb     # board checks only, on another board file

Runs KiCad's ERC and DRC (with schematic parity), then checks what DRC can't know: the footprints
match the datasheets of the parts we actually bought, the mains copper is as wide and as fixed as we
designed it, the antenna keep-out still covers the module, the board fits JLCPCB's cheapest tier, and
holes and copper keep clear of the board edge. Exits non-zero if anything fails.

Checks are relative to each footprint, so moving parts in KiCad doesn't trip them. If you change a part
on purpose (another relay, another terminal block), update its entry below from that part's datasheet.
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
PCB = os.path.join(ROOT, "brewdial-carrier.kicad_pcb")
SCH = os.path.join(ROOT, "brewdial-carrier.kicad_sch")
PRO = os.path.join(ROOT, "brewdial-carrier.kicad_pro")
DRU = os.path.join(ROOT, "brewdial-carrier.kicad_dru")
CLI = os.path.join(os.path.dirname(sys.executable), "kicad-cli.exe")
mm = pcbnew.ToMM
TOL = 0.02

failures = []


def check(ok, what):
    print("  %s  %s" % ("ok  " if ok else "FAIL", what))
    if not ok:
        failures.append(what)


# ---------------------------------------------------------------------------------------------------
# Datasheet facts. Each entry: pad number -> (x, y), or a list of them for doubled pins, relative to the first pad listed, before the
# footprint's rotation, plus the drill. All from the parts' own datasheets, checked 2026-12.
# ---------------------------------------------------------------------------------------------------
def devkit():
    # ESP32-S3-DevKitC-1: two 22-pin rows, 2.54 mm pitch, rows 25.4 mm apart (measured on the board;
    # Espressif's own footprint says 22.86, which is wrong). 1.0 mm drill for the header pins.
    pads = {str(i + 1): (0.0, 2.54 * i) for i in range(22)}
    pads.update({str(i + 23): (25.4, 2.54 * i) for i in range(22)})
    return pads


FOOTPRINTS = {
    # ref prefix: (description, pads, drill mm, footprints with this prefix)
    "U1": ("ESP32-S3-DevKitC-1, rows 25.4 mm apart", devkit(), 1.0),
    # Omron G2RL-1A-E: six 1.3 mm holes in two rows 7.5 mm apart; coil pins at 0, the doubled contact
    # pins 13 and 14 at 20 and 25 mm along
    "K": ("Omron G2RL-1A-E relay", {"A1": [(0, 0)], "A2": [(7.5, 0)], "13": [(0, 20), (7.5, 20)],
                                    "14": [(0, 25), (7.5, 25)]}, 1.3),
    # Hi-Link HLK-5M05: pins 2 at (0, 6), 3 at (33.6, -6), 4 at (33.6, 12) from pin 1; 1.0 mm drill for 0.8 mm pins
    "PS1": ("Hi-Link HLK-5M05", {"1": (0, 0), "2": (0, 6.0), "3": (33.6, -6.0), "4": (33.6, 12.0)}, 1.0),
    # Schurter 0031.8201: pins 22.5 mm apart, 1.3 mm holes, plus a 2.7 mm unplated peg hole in the middle
    "F1": ("Schurter 0031.8201 fuse holder", {"1": (0, 0), "2": (22.5, 0), "": (11.25, 0)}, None),
    "F2": ("Schurter 0031.8201 fuse holder", {"1": (0, 0), "2": (22.5, 0), "": (11.25, 0)}, None),
    # Phoenix 1731035 (MKDS 3/3-7.5): 3 pins, 7.5 mm pitch, 0.9 mm square pins (1.3 recommended, 1.4 fitted)
    "J1": ("Phoenix 1731035 terminal block", {"1": (0, 0), "2": (7.5, 0), "3": (15.0, 0)}, 1.4),
    "J7": ("Phoenix 1731035 terminal block", {"1": (0, 0), "2": (7.5, 0), "3": (15.0, 0)}, 1.4),
    "J8": ("Phoenix 1731035 terminal block", {"1": (0, 0), "2": (7.5, 0), "3": (15.0, 0)}, 1.4),
}
FUSE_DRILLS = {"1": 1.3, "2": 1.3, "": 2.7}

# Mains nets: narrowest track allowed (mm). The trunk is 4 mm; these are the narrowings we designed
# around the relays and the PSU. Tracks must be locked, with no vias and no zones on these nets.
MAINS_MIN_WIDTH = {"/L_IN": 4.0, "/L_RELAY": 4.0, "/PE": 4.0, "/HEAT_H": 1.9, "/COOL_H": 1.9,
                   "/N": 1.0, "/L_PSU": 1.0}

# Custom DRC rules that hold the mains isolation together (rule name -> minimum, mm).
DRU_RULES = {"mains_to_lv": 6.0, "mains_board_edge": 3.0, "mains_npth_hole": 1.0,
             "mains_relay_contact_pins": 2.9, "gnd_npth_hole": 0.5}

JLC_MAX = (100.0, 100.0)   # cheapest tier: up to 100 x 100 mm, 2 layers
JLC_HOLE_TO_EDGE = 0.5     # mm, drill edge to board edge
JLC_COPPER_TO_EDGE = 0.3   # mm, copper to board edge (routed outline)

# DevKit module (antenna end) keep-out, in U1's frame relative to pad 1 (module plus 3 mm): full width
# beyond the end of the header rows, then narrowed between the first header pins.
ANTENNA = [(0.7, -12.0, 24.7, -1.12), (1.7, -1.12, 23.64, 3.88)]


# Head supply (J2 pin 1). The path from each source to +5V_HEAD is found from the board's nets, so a changed
# part or route changes the result. Drops are at the head's current. The numbers are typical and worst-case
# readings; where they're assumed, the comment says so. Check them against the parts you actually fit.
HEAD_NET = "/+5V_HEAD"
HEAD_SOURCES = {
    # net: (what feeds it, typical V, worst-case low V)
    "/+5V_PS": ("PS1 HLK-5M05 on mains", 5.0, 4.8),             # Hi-Link: 5.0 V +-0.2 V
    "/DEVKIT_5V": ("DevKit USB, JP3 closed", 4.7, 4.35),         # USB 5.0 V (-5 %) less the DevKit's own
                                                                # input diode. Assumed: not measured
}
SCHOTTKY_VF = {"SS34": (0.35, 0.45)}   # V at 0.1-0.5 A, 25 C (typ, worst): typical-curve reading, assumed
PTC_R = {"500mA PTC 1206": (0.4, 1.0)} # ohm (typ, R1max) for 0.5 A-hold 1206 parts, e.g. Bourns MF-NSMF050
# Heads: (lowest VBUS/5 V input it runs from, current it draws in A). Currents are assumed until measured.
HEADS = {
    # Measured on v1: dark at 4.2, 4.5 and 4.67 V on header VBUS, runs at 5.0 V from USB (2026-12-15/16).
    # The real threshold between those isn't measured yet, so 4.9 V is a guess with margin. Header VBUS is
    # wired straight to the AXP2101's VBUS input, but Waveshare only documents USB-C and BAT as power inputs
    "Waveshare AMOLED 1.75": (4.9, 0.3),
    # HX3406 buck (VCC_5V -> 3.3 V) on Elecrow's main board; ~3.6 V allows for its dropout. Unverified
    "Elecrow CrowPanel 2.1": (3.6, 0.5),
}


def rel(fp, pad, origin):
    """Pad position relative to origin pad, rotated back into the footprint's own frame."""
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
            # U1 frame -> board (KiCad rotation, y down)
            bx = cx * math.cos(a) + cy * math.sin(a)
            by = -cx * math.sin(a) + cy * math.cos(a)
            pt = pcbnew.VECTOR2I(int(o.GetX() + pcbnew.FromMM(bx)), int(o.GetY() + pcbnew.FromMM(by)))
            if not z.Outline().Contains(pt, -1, pcbnew.FromMM(0.05)):
                missed.append("(%.1f, %.1f)" % (cx, cy))
    check(not missed, "keep-out covers the module end of U1 (module + 3 mm)%s" % (
        ": misses " + ", ".join(missed) if missed else ""))


def head_paths(board, bridged):
    """Every path from a source net to HEAD_NET through two-pad series parts, as lists of footprints.
    Diodes pass only anode (pad 2) to cathode (pad 1); a JP is taken as closed; refs in `bridged` as 0 ohm."""
    edges = {}   # net -> [(next net, footprint)]
    for fp in board.GetFootprints():
        ref = fp.GetReference()
        pads = {p.GetNumber(): p.GetNetname() for p in fp.Pads()}
        if len(pads) != 2 or not (ref[:1] in "DFR" or ref.startswith("JP")) or ref.startswith("LED"):
            continue
        a, b = pads.get("1"), pads.get("2")
        if not a or not b or "GND" in (a, b):
            continue
        if ref[0] == "D" and ref not in bridged:
            edges.setdefault(b, []).append((a, fp))   # anode -> cathode only
        else:
            edges.setdefault(a, []).append((b, fp))
            edges.setdefault(b, []).append((a, fp))
    found = {}

    def walk(net, seen, path):
        if net == HEAD_NET:
            found.setdefault(path[0][0], []).append([fp for _, fp in path[1:]])
            return
        for nxt, fp in edges.get(net, []):
            if nxt not in seen:
                walk(nxt, seen | {nxt}, path + [(nxt, fp)])

    for src in HEAD_SOURCES:
        walk(src, {src}, [(src, None)])
    return found


def check_head_supply(board, bridged):
    print("\nHead supply (J2 pin 1)%s" % (" with %s bridged" % ", ".join(sorted(bridged)) if bridged else ""))
    paths = head_paths(board, bridged)
    check(set(paths) == set(HEAD_SOURCES), "a path to %s from each source (%s)" % (
        HEAD_NET, ", ".join(HEAD_SOURCES[s][0] for s in paths) or "none"))
    for src, plist in paths.items():
        name, v_typ, v_low = HEAD_SOURCES[src]
        for parts in plist:
            for head, (v_min, amps) in HEADS.items():
                typ, low, chain, unknown = v_typ, v_low, [], []
                for fp in parts:
                    ref, val = fp.GetReference(), fp.GetValue()
                    if ref in bridged or ref.startswith("JP"):
                        chain.append(ref + " 0")
                    elif ref[0] == "D" and val in SCHOTTKY_VF:
                        d = SCHOTTKY_VF[val]
                        typ, low = typ - d[0], low - d[1]
                        chain.append("%s -%.2f" % (ref, d[1]))
                    elif ref[0] == "F" and val in PTC_R:
                        r = PTC_R[val]
                        typ, low = typ - r[0] * amps, low - r[1] * amps
                        chain.append("%s -%.2f" % (ref, r[1] * amps))
                    else:
                        unknown.append("%s (%s)" % (ref, val))
                if unknown:
                    check(False, "%s from %s: no drop figure for %s; add one above" % (head, name, ", ".join(unknown)))
                    continue
                check(low >= v_min, "%s from %s: %.2f V typ, %.2f V worst, needs %.2f V at %.1f A [%s]" % (
                    head, name, typ, low, v_min, amps, ", ".join(chain)))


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
                a, b = chain.CPoint(k), chain.CPoint((k + 1) % n)
                edges.append((mm(a.x), mm(a.y), mm(b.x), mm(b.y)))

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
    bridged = {r for a in sys.argv[1:] if a.startswith("--bridge=") for r in a[9:].split(",") if r}
    check_head_supply(board, bridged)
    if "--no-kicad" not in sys.argv:
        check_kicad()
    print("\n%s" % ("All checks passed." if not failures else "%d check(s) FAILED." % len(failures)))
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
