# Block diagram

Power and signal flow, as in `brewdial-carrier.kicad_sch`. Net names are the schematic's, without the leading `/`.
Everything crossing the dashed **isolation slot** goes through PS1 (the supply's internal isolation) or K1/K2 (the
gap between coil and contacts). No copper crosses the slot.

```mermaid
flowchart LR
  subgraph MAINS["MAINS ZONE: 120 VAC"]
    direction TB
    J1["J1 mains in<br/>1 L_IN, 2 N, 3 PE"]
    F1["F1 8 A T 5x20<br/>(relays)"]
    F2["F2 1 A T 5x20<br/>(PSU)"]
    RV1["RV1 10D271K<br/>(optional)"]
    J7["J7 heat outlet<br/>1 HEAT_H, 2 N, 3 PE"]
    J8["J8 cool outlet<br/>1 COOL_H, 2 N, 3 PE"]
    J1 -- L_IN --> F1
    J1 -- L_IN --> F2
    F2 -- L_PSU --- RV1
    J1 -. "N, PE straight through" .- J7
    J1 -. "N, PE straight through" .- J8
  end

  subgraph SLOT["ISOLATION SLOT (2 mm routed, 6 mm copper keep-out)"]
    direction TB
    PS1["PS1 HLK-5M05<br/>AC in | 5 V out"]
    K1["K1 G2RL-1A-E-DC5<br/>contacts 13-14 | coil A1-A2"]
    K2["K2 G2RL-1A-E-DC5<br/>contacts 13-14 | coil A1-A2"]
  end

  F2 -- "L_PSU, N" --> PS1
  F1 -- L_RELAY --> K1
  F1 -- L_RELAY --> K2
  K1 -- HEAT_H --> J7
  K2 -- COOL_H --> J8

  subgraph LV["LOW-VOLTAGE ZONE: 5 V / 3.3 V"]
    direction TB
    D1["D1 SS34"]
    V5(["+5V"])
    D2["D2 SS34"]
    JP3["JP3 USB bring-up<br/>(open; bypasses D2)"]
    DK["U1 ESP32-S3-DevKitC-1<br/>5V pin (DEVKIT_5V)"]
    V33(["+3V3 from the DevKit's regulator"])
    D3["D3 SS34"]
    F3["F3 500 mA PTC"]
    J2["J2 head<br/>+5V_HEAD, GND, HEAD_TX/RX, AUX1/2"]
    Q1["Q1 AO3400A + D4 flyback"]
    Q2["Q2 AO3400A + D5 flyback"]
    J3["J3 aux out"]
    J45["J4 / J5 sensor ports<br/>DATA, ID, SDA, SCL"]
    J6["J6 Qwiic"]
    U2["U2 MCP23008 @0x20<br/>NOT FITTED on v1"]
    J9["J9 expansion<br/>EXP_GP0/1"]
    D1 --> V5
    V5 --> D2 --> DK
    V5 --- JP3 --- DK
    V5 --> D3 -- 5V_HEAD_D --> F3 -- "+5V_HEAD" --> J2
    DK --> V33
    V33 --> J3 & J45 & J6 & U2 & J9
    DK -- "GPIO6 HEAT_EN" --> Q1
    DK -- "GPIO7 COOL_EN" --> Q2
    DK -- "GPIO17/18 UART" --> J2
    DK -- "GPIO10/11" --> J2
    DK -- "GPIO15/16 CH3/CH4" --> J3
    DK -- "GPIO5/4 DATA, GPIO1/2 ID" --> J45
    DK -- "GPIO8 SDA, GPIO9 SCL" --> J45 & J6 & U2
    DK -- "GPIO12 INT, GPIO13 RST" --> U2
    U2 --> J9
  end

  PS1 -- "+5V_PS" --> D1
  Q1 -- K1_COIL --> K1
  Q2 -- K2_COIL --> K2
  V5 -- "coil A1" --> K1 & K2
```

## Notes

- **5 V path.** PS1 -> D1 -> +5V. +5V feeds the DevKit's 5V pin through D2, so a USB cable on the DevKit can't
  back-feed the rail. JP3 shorts D2 so the rail can be powered from USB during bring-up. Close it only with mains
  unplugged.
- **Head power.** +5V -> D3 -> F3 (500 mA PTC) -> +5V_HEAD on J2 pins 1 and 2.
- **3V3** comes from the DevKit's regulator (DevKit pins 1 and 2). The carrier has no 3.3 V regulator of its own.
- **Relay drivers.** A GPIO drives R2/R5 (100R) into the gate of Q1/Q2. R3/R6 (10k) pull the gate down, so the relays
  stay off while the ESP32 boots. Each coil runs from +5V (A1) to the drain (A2), with D4/D5 as flyback diodes. The
  HEAT (LED2) and COOL (LED3) LEDs run from +5V through R4/R7 to the drain, so they light when the coil is on.
- **LED1** (5V) lights when +5V is up (R1 to GND).
- **Mains.** F1 protects both relay contacts (L_RELAY). F2 protects PS1 and RV1 (L_PSU). N and PE go straight from J1
  to J7/J8. PE connects to nothing else on the board. The panel is bonded off-board (see
  [box-wiring.md](box-wiring.md)).
