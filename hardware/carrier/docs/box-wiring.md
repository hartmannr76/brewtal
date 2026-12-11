# Box wiring

How the board connects to the outside world inside the Hammond 1554P2GY. Wall positions and the stack-up come from
[../README.md](../README.md) (Enclosure section), which explains how they were derived. The positions are **planned,
not measured on a real box**. See [verification.md](verification.md).

> Mains. Never work in the box with the plug cord connected. Check every conductor with a meter, not by colour alone.

```mermaid
flowchart LR
  WALL(["Wall outlet"]) --> PLUG["Plug cord<br/>16 AWG+, L/N/PE"]
  PLUG -- "gland 3 (M16)" --> SPL{{"PE splice<br/>(lever connector)"}}
  SPL -- L, N, PE --> J1["J1 1 L / 2 N / 3 PE"]
  SPL -- "PE, green/yellow 16 AWG+" --> PANEL["1554NPL steel panel<br/>ring terminal under an insert screw"]
  J7["J7 1 H / 2 N / 3 G"] -- "gland 1 (M16)" --> HEAT["Heat outlet cord<br/>(cord-end socket)"]
  J8["J8 1 H / 2 N / 3 G"] -- "gland 2 (M16)" --> COOL["Cool outlet cord<br/>(cord-end socket)"]
  J2["J2 head"] -- "LV gland M16" --> HEAD["Display head cable"]
  J45["J4 / J5 sensors"] -- "LV glands M12 x2" --> PROBES["Probe cables"]
```

## Cords and terminals

| Cord | Gland | Terminal | Pin 1 | Pin 2 | Pin 3 |
| --- | --- | --- | --- | --- | --- |
| Mains plug cord | 3 | J1 | L (L_IN) | N | PE |
| Heat outlet (cord-end socket) | 1 | J7 | H, switched L (HEAT_H) | N | G (PE) |
| Cool outlet (cord-end socket) | 2 | J8 | H, switched L (COOL_H) | N | G (PE) |

- J1, J7 and J8 are one column at layout x 13, with their wire entries facing the board's left (mains) edge. From the top
  of the board: J7 at y 11 / 18.5 / 26, J8 at 35 / 42.5 / 50, J1 at 59 / 66.5 / 74.
- Use 16 AWG or heavier. Strip each jacket so it ends just inside the gland, and leave PE the longest conductor.
- There is no inlet fuse. The plug cord is protected only by the house breaker. F1 (8 A) protects J7/J8, and F2 (1 A)
  protects PS1.

## Finding L and N with a meter

Cord colours vary, and cord-end sockets aren't always wired to standard. With every cord unplugged:

1. **Plug cord.** Measure continuity from each conductor to the plug's blades. On a NEMA 5-15 plug, the narrow blade
   is L (hot), the wide blade is N and the round pin is PE. Mark each conductor before it goes into J1.
2. **Outlet cords.** Measure from each conductor to the socket's contacts the same way: narrow slot = H to pin 1,
   wide slot = N to pin 2, round = G to pin 3.
3. After wiring, with the plug still out: check J1-1 to the narrow blade, J1-3 to the round pin, and J1-3 to the steel
   panel. Each should read near 0 ohm. J1-1 to the panel should be open.

## Glands (planned positions)

Box coordinates: origin at the box centre. L runs along the length and W across the width. The board's mains edge faces
the long wall at W = -54.2. z is height above the inside floor.

| Gland | Wall | L | z | Size | Carries |
| --- | --- | --- | --- | --- | --- |
| 1 | mains, W = -54.2 | -31.5 | 25 | M16 x 1.5, hole 16.0-16.3 | heat outlet cord to J7 |
| 2 | mains, W = -54.2 | -7.5 | 25 | M16 x 1.5 | cool outlet cord to J8 |
| 3 | mains, W = -54.2 | +16.5 | 25 | M16 x 1.5 | plug cord to J1 |
| head | LV, W = +54.2 | +12 | 50 | M16 | display head cable to J2 |
| probe 1 | LV, W = +54.2 | -6 | 50 | M12 | sensor cable to J4 |
| probe 2 | LV, W = +54.2 | -22 | 50 | M12 | sensor cable to J5 |

- Each mains gland lines up with the middle pin of its terminal. Turn the nuts so their flats face each other: the
  gland 1 nut then clears the corner column by about 1 mm.
- The glands must clamp the cord jacket, not the conductors.
- The LV glands are at z 50 so their nuts clear the DevKit, whose top is at z 34.6.
- There's no USB cutout. To use USB, take the DevKit out of the box.

## Earth bond

Bond the steel panel to PE: crimp a ring terminal, fit it under one of the panel's M3 insert screws, and run a
green/yellow lead (16 AWG or heavier) to the incoming PE. Splice it ahead of J1 with a lever connector (e.g. WAGO 221)
rather than clamping two wires in J1, unless the terminal's datasheet allows two wires. On the board, PE runs from J1-3
to J7-3 and J8-3 and nowhere else.

## Mounting hardware

| Hole | Layout x, y | Side | Hardware |
| --- | --- | --- | --- |
| H1 | 30, 4 | mains | **Nylon** standoff, screw and washer: required. The hole edge is 3.4 mm from the HEAT_H track |
| H3 | 30, 96.5 | mains | **Nylon** standoff, screw and washer: required |
| H2 | 96, 22 | LV, by the antenna | Nylon recommended |
| H4 | 86.4, 84 | LV, under the DevKit | Nylon recommended; low pan head (2 mm or less) |

All four are 3.2 mm unplated holes with a copper-free ring on both layers (9 mm across; 7 mm at H4). The panel
screws to the box's four inserts with the M3 x 8 screws Hammond lists (1591MM100). Drill the panel for the standoffs at
the H1-H4 positions, given in box coordinates in [../README.md](../README.md). If a barrier fin is added under the slot,
it must be plastic.
