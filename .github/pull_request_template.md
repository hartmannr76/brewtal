## Summary

- <!-- What changed and why -->

## Verification

- [ ] CI `PR Gate` passes (rules, host integration/bench, contact sheets)
- [ ] **UI / LVGL / display driver / memory changes:** ran `tools/device_bench.py --check` on hardware *(or N/A)*
- [ ] **Touch changes:** verified edge-drag tracking and center-tap on hardware *(or N/A)*
- [ ] **Wire format (`proto/brewdial.proto` / `codec.cpp`):** preserved v1 golden-byte compatibility or bumped `proto_ver` *(or N/A)*
- [ ] **Host benchmark baseline (`bench/host_baseline.csv`):** any increase is intentional and explained above *(or N/A)*
