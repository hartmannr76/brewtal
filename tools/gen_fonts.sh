#!/usr/bin/env bash
# Regenerates the LVGL fonts for a given panel diameter:
#   tools/gen_fonts.sh 480        -> lib/fonts/480/src/*.c
#   tools/gen_fonts.sh 360        -> lib/fonts/360/src/*.c  (new sizes: also add a library.json)
# Needs: node/npm, python3 + fontTools + brotli  (pip install fonttools brotli).
# PYTHON=python tools/gen_fonts.sh 480  if your python is called that (Windows).
# Sizes are the mockup's, scaled from a 360 px reference.
set -euo pipefail
DIA="${1:-480}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/lib/fonts/$DIA/src"
mkdir -p "$OUT"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
cd "$WORK"
npm init -y >/dev/null
npm i --silent lv_font_conv @tabler/icons-webfont inter-ui
${PYTHON:-python3} - <<'PY'
import math
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.pens.transformPen import TransformPen
src = "node_modules/inter-ui/variable/InterVariable.woff2"
for w, opsz in ((200, 32), (300, 32), (360, 32), (450, 14), (560, 14), (600, 14)):
    f = TTFont(src); f.flavor = None
    instantiateVariableFont(f, {"wght": w, "opsz": opsz}).save(f"Inter-{w}.ttf")
for w, opsz in ((360, 32), (400, 32)):
    f = TTFont(src); f.flavor = None
    f = instantiateVariableFont(f, {"wght": w, "opsz": opsz})
    glyf, gset = f["glyf"], f.getGlyphSet()
    xform = (1, 0, math.tan(math.radians(4.5)), 1, 0, 0)
    for name in list(glyf.keys()):
        if glyf[name].numberOfContours == 0: continue
        pen = TTGlyphPen(gset)
        gset[name].draw(TransformPen(pen, xform))
        glyf[name] = pen.glyph()
    f.save(f"Inter-{w}-Slant4.ttf")
PY
C=node_modules/.bin/lv_font_conv
T=node_modules/@tabler/icons-webfont/dist/fonts/tabler-icons.ttf
TXT="0x20-0x7E,0xB0,0xB7"
ICO="0xefa1,0xec0b,0xed45,0xed46,0xeb38,0xfad2,0xeb52,0xea8a,0xea5e,0xeb20,0xea60,0xec2c,0xef40"
# beer snowflake pause play temperature calendar-repeat wifi device-mobile check settings
# chevron-left flame list-details
DIG="0x2D-0x2E,0x30-0x39"
UNIT="0xB0,0x43,0x46"                              # deg C F
CAPS="0x20-0x5A,0xB7"                              # space .. Z, middle dot
px() { ${PYTHON:-python3} -c "print(round($1 * $DIA / 360))"; }
gen() { $C --no-compress --bpp 4 --format lvgl --lv-include lvgl.h "$@"; }
gen --size "$(px 94)" --font Inter-360-Slant4.ttf -r $DIG --lv-font-name brew_font_num_big  -o "$OUT/brew_font_num_big.c"
gen --size "$(px 68)" --font Inter-200.ttf -r $DIG --lv-font-name brew_font_num_hist -o "$OUT/brew_font_num_hist.c"
gen --size "$(px 18)" --font Inter-400-Slant4.ttf -r $UNIT --lv-font-name brew_font_deg_big  -o "$OUT/brew_font_deg_big.c"
gen --size "$(px 14)" --font Inter-300.ttf -r $UNIT --lv-font-name brew_font_deg_hist -o "$OUT/brew_font_deg_hist.c"
gen --size "$(px 18)" --font Inter-450.ttf -r $TXT --lv-font-name brew_font_status -o "$OUT/brew_font_status.c"
gen --size "$(px 16)" --font Inter-450.ttf -r $TXT --lv-font-name brew_font_small  -o "$OUT/brew_font_small.c"
gen --size "$(px 25)" --font Inter-450.ttf -r $TXT --font $T -r $ICO --lv-font-name brew_font_menu      -o "$OUT/brew_font_menu.c"
gen --size "$(px 25)" --font Inter-560.ttf -r $TXT --font $T -r $ICO --lv-font-name brew_font_menu_bold -o "$OUT/brew_font_menu_bold.c"
gen --size "$(px 10)" --font Inter-600.ttf -r $CAPS --lv-font-name brew_font_caps  -o "$OUT/brew_font_caps.c"
echo "fonts for ${DIA}px written to $OUT"
