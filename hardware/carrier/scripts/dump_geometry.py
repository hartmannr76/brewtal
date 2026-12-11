"""Dump board geometry for enclosure planning (mm, origin = board top-left, +y down).

  python scripts/dump_geometry.py brewdial-carrier.kicad_pcb
"""
import sys
import pcbnew

OX, OY = 100.0, 100.0        # sheet position of the board's top-left corner
mm = pcbnew.ToMM


def loc(x, y):
    return mm(x) - OX, mm(y) - OY


def bbox(b):
    x1, y1 = loc(b.GetX(), b.GetY())
    return x1, y1, x1 + mm(b.GetWidth()), y1 + mm(b.GetHeight())


def main(path):
    board = pcbnew.LoadBoard(path)
    print("Board edge bbox: %.2f, %.2f -> %.2f, %.2f" % bbox(board.GetBoardEdgesBoundingBox()))
    print("\nEdge.Cuts shapes:")
    for d in board.GetDrawings():
        if d.GetLayer() == pcbnew.Edge_Cuts:
            print("  %-10s bbox %.2f,%.2f -> %.2f,%.2f" % ((d.ShowShape(),) + bbox(d.GetBoundingBox())))
    print("\nRule areas:")
    for z in board.Zones():
        if z.GetIsRuleArea():
            print("  %-16s bbox %.2f,%.2f -> %.2f,%.2f" % ((z.GetZoneName(),) + bbox(z.GetBoundingBox())))
    print("\nFootprints: ref, value, side, x, y, rot, courtyard bbox, pads, 3D models")
    for fp in sorted(board.GetFootprints(), key=lambda f: f.GetReference()):
        x, y = loc(fp.GetX(), fp.GetY())
        cy = fp.GetCourtyard(pcbnew.F_CrtYd if not fp.IsFlipped() else pcbnew.B_CrtYd)
        cb = bbox(cy.BBox()) if cy.OutlineCount() else bbox(fp.GetBoundingBox(False))
        pads = []
        for p in fp.Pads():
            px, py = loc(p.GetX(), p.GetY())
            if p.GetAttribute() == pcbnew.PAD_ATTRIB_NPTH or fp.GetReference().startswith("H"):
                pads.append("%s@(%.2f,%.2f) drill %.2f" % (p.GetNumber(), px, py, mm(p.GetDrillSizeX())))
        models = [m.m_Filename.split("/")[-1] for m in fp.Models()]
        print("  %-5s %-38s %s (%.2f, %.2f) rot %5.1f  crtyd %.1f,%.1f -> %.1f,%.1f  %s %s" % (
            fp.GetReference(), fp.GetValue()[:38], "B" if fp.IsFlipped() else "F", x, y,
            fp.GetOrientationDegrees(), *cb, " ".join(pads), models))
        print("        fp: %s" % fp.GetFPIDAsString())


if __name__ == "__main__":
    main(sys.argv[1])
