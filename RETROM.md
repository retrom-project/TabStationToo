# Retrom browser integration

The upstream mirror is `wasm`. The pinned maintenance branch and upstream commit are recorded in
`retrom-fork.json`; feature work branches from that baseline. Retrom changes are not merged into
the upstream mirror. Candidate builds are explicit through `.github/rpg-runtime/build-candidate.sh`.

`pcsx2-wasm/retrom/pcsx2-retrom.mjs` exports the host-independent `pcsx2-host-v1` interface.
A fresh same-origin blank frame owns one PCSX2 WASM instance, a 2D presentation canvas receiving
WebGPU `ImageBitmap` frames (or 2D software-renderer frames as fallback), WebAudio SPU2 output with
host volume control, two DualShock 2 standard gamepad ports, and the shared-memory `WebDisc` bridge
connected directly to Retrom Content I/O v1 (`ContentReaderV1`).

Checkpoints use `pcsx2-state-v1`: a content-bound envelope containing an uncompressed native `.p2s`
save state (`EmuCore/SavestateCompressionType=0`) and active `.ps2` memory card images, compressed
once at `retrom-runtime`'s public storage boundary. Capture pauses the VM cleanly; restore loads
memory cards and boot save state in a fresh runtime instance before resuming execution.

Minimal C++ fork patches: configurable `WebDisc` read timeout (`-disc-timeout 0` lets Retrom Content
I/O manage idle timeouts), VM pause/resume exports (`pcsx2web_set_paused` / `pcsx2web_is_paused`),
`ColorClip` mapping to core-spec filterable `RGBA16Float` in `GSDeviceWebGPU` (avoiding
`RGBA16Unorm` `UnfilterableFloat` validation errors on `texture-formats-tier1` WebGPU adapters),
`PS_TEX_UNORM8` channel swizzle (`(0, 0, 0, r)`) in `GSDeviceWebGPU` / `tfx.wgsl` so paletted
`Format::UNorm8` (`R8Unorm`) textures return palette indices in `.a` as required by PCSX2's HW
renderer (matching Vulkan/OpenGL/DX11 `UNorm8` swizzle behavior), `GSDeviceWebGPU` TFX pipeline
key normalization (excluding dynamic blend constants) and mid-pass attachment clear/invalidation
handling, `InputIsoFile` / `CDVDisoReader` support for MODE1/2352 raw CD images and `MODE1_RAW`
CHDs, and `VuAddSubHack` ChopZero emulation in the WASM EE/VU0 JITs and VU0 interpreter.

`pcsx2-wasm/retrom/checkpoint.mjs` initializes default `slot1.ps2` images as valid formatted 8 MiB
PS2 MCFS memory cards (with Hamming ECC) so fresh launches do not require in-game formatting.
`pcsx2-wasm/retrom/pcsx2-retrom.mjs` mounts primary BIOS at `/bios/bios.bin` and optional companion
files (`options.bios.rom1`, `rom2`, `nvm`, `mec`) at `/bios/bios.<ext>` matching PCSX2's `LoadExtraRom`
and NVRAM/MEC resolution.

Run `node --test pcsx2-wasm/retrom/*.test.mjs` for disc-bridge, checkpoint, surface, and input regressions.
