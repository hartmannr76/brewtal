# Verify and export fabrication package for BrewDial Carrier LV (50 x 100 mm).
$ErrorActionPreference = "Stop"
$kicadBin = "C:\Program Files\KiCad\10.0\bin"
$py  = Join-Path $kicadBin "python.exe"
$cli = Join-Path $kicadBin "kicad-cli.exe"
$root = Split-Path -Parent $PSScriptRoot
$pcb  = Join-Path $root "brewdial-carrier-lv.kicad_pcb"
$sch  = Join-Path $root "brewdial-carrier-lv.kicad_sch"
$exp  = Join-Path $root "exports"
$fab  = Join-Path $exp "fab"
$gerb = Join-Path $fab "gerbers"

& $py (Join-Path $PSScriptRoot "verify.py")
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

New-Item -ItemType Directory -Force -Path $fab, $gerb | Out-Null
& $cli sch export pdf -o (Join-Path $exp "brewdial-carrier-lv-sch.pdf") $sch
& $cli pcb export pdf --layers "F.Cu,B.Cu,F.Silkscreen,B.Silkscreen,F.Fab,Edge.Cuts" --mode-multipage -o (Join-Path $exp "brewdial-carrier-lv-pcb.pdf") $pcb
& $cli pcb export gerbers --layers "F.Cu,B.Cu,F.Paste,B.Paste,F.Silkscreen,B.Silkscreen,F.Mask,B.Mask,Edge.Cuts" -o $gerb $pcb
& $cli pcb export drill --excellon-units mm --generate-map --map-format pdf -o $gerb $pcb
Compress-Archive -Force -Path (Join-Path $gerb "*") -DestinationPath (Join-Path $fab "brewdial-carrier-lv-jlcpcb.zip")
& $py (Join-Path $PSScriptRoot "jlc_assembly.py") $pcb
Write-Host "Exports complete -> $exp"
