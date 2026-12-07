# Checks, then exports, for the carrier. Read-only on the KiCad files. Run from the carrier folder:
#   pwsh scripts\export.ps1
$ErrorActionPreference = "Stop"
$py = "C:\Program Files\KiCad\10.0\bin\python.exe"
$k  = "C:\Program Files\KiCad\10.0\bin\kicad-cli.exe"
$sch = "brewdial-carrier.kicad_sch"
$pcb = "brewdial-carrier.kicad_pcb"
New-Item -ItemType Directory -Force exports | Out-Null

# checks: ERC, DRC, datasheet footprints, mains copper, antenna keep-out, JLCPCB limits
& $py scripts\verify.py | Tee-Object exports\verify.txt
if ($LASTEXITCODE -ne 0) { throw "verify.py failed; nothing exported (see exports\verify.txt)" }
& $k sch erc --severity-all -o exports\erc.rpt $sch | Out-Null
& $k pcb drc --severity-all --schematic-parity -o exports\drc.rpt $pcb | Out-Null
& $py scripts\dump_geometry.py $pcb > exports\geometry.txt

# documents
& $k sch export pdf -o exports\brewdial-carrier-schematic.pdf $sch | Out-Null
& $k pcb export pdf --mode-multi -o exports\brewdial-carrier-pcb.pdf `
    --layers "F.Cu,B.Cu,F.Silkscreen,B.Silkscreen,F.Fab,F.Courtyard,Edge.Cuts,User.Comments" `
    --common-layers "Edge.Cuts" $pcb | Out-Null
# print at 100% (no fit-to-page) and set the real parts on it before ordering
& $k pcb export pdf --mode-single --scale 1 -o exports\brewdial-carrier-fit-test-1to1.pdf `
    --layers "F.Cu,F.Silkscreen,F.Fab,F.Courtyard,Edge.Cuts" $pcb | Out-Null
& $k sch export bom -o exports\brewdial-carrier-bom.csv --fields 'Reference,Value,Footprint,${QUANTITY}' `
    --labels 'Refs,Value,Footprint,Qty' --group-by 'Value,Footprint' --exclude-dnp $sch | Out-Null

# renders
foreach ($side in "top", "bottom") {
    & $k pcb render --side $side --quality high --background opaque -w 2000 -h 2000 `
        -o "exports\brewdial-carrier-3d-$side.png" $pcb | Out-Null
    & $k pcb render --side $side --rotate "-45,0,45" --quality high --background opaque -w 2000 -h 1500 --zoom 0.9 `
        -o "exports\brewdial-carrier-3d-iso-$side.png" $pcb | Out-Null
}

# fabrication: Gerbers + Excellon, zipped for JLCPCB
Remove-Item exports\fab -Recurse -ErrorAction SilentlyContinue
New-Item -ItemType Directory exports\fab | Out-Null
& $k pcb export gerbers -o exports\fab\ `
    --layers "F.Cu,B.Cu,F.Paste,B.Paste,F.Silkscreen,B.Silkscreen,F.Mask,B.Mask,Edge.Cuts" $pcb | Out-Null
& $k pcb export drill -o exports\fab\ --format excellon --drill-origin absolute --excellon-units mm `
    --excellon-separate-th --generate-map --map-format gerberx2 $pcb | Out-Null
Compress-Archive -Force -DestinationPath exports\fab\brewdial-carrier-jlcpcb.zip `
    -Path (Get-ChildItem exports\fab -Include *.gtl,*.gbl,*.gtp,*.gbp,*.gto,*.gbo,*.gts,*.gbs,*.gm1,*.drl,*.gbrjob -Recurse)
& $py scripts\jlc_assembly.py $pcb      # JLCPCB assembly BOM + CPL for the SMD parts
Get-ChildItem exports, exports\fab | Select-Object Name, Length | Format-Table -AutoSize
