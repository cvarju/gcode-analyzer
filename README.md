# G-code Analyzer & Visualizer

A browser-based tool for inspecting FDM 3D-printer G-code: it renders the toolpath in 3D, estimates print
time with a **trapezoidal motion planner** (acceleration + cornering limits, the way Marlin plans moves) rather than
plain distance / feedrate, works out material use and cost, and flags likely print problems such as
unsupported overhangs, short layer times and moves outside the build volume.

Everything runs locally in the browser. Files are parsed in a Web Worker and never uploaded.

> Screenshots: _add `docs/screenshot-overview.png`, `docs/screenshot-layer.png` here_

## Features

**Loading and parsing**
- Drag-and-drop or file picker (`.gcode`, `.gco`, `.g`), or **Load sample** for a bundled demo print.
- A streaming, byte-level parser runs in a Web Worker with a progress bar. It reads raw bytes without
  allocating a string per line, so files of 100 MB or more parse without freezing the UI.
- Supports `G0/G1`, `G2/G3` arcs (I/J and R forms, interpolated into segments), `G4` dwell, `G10/G11` firmware
  retraction, `G20/G21` units, `G28` homing, `G90/G91`, `M82/M83` with Marlin semantics, `G92` resets
  (including XYZ offsets), and `F` feedrates. Line numbers, checksums and `( )` comments are handled too.
- Classifies moves as extrusion, travel, retraction (including wipe-while-retracting), unretraction and Z-hop.
- Reads slicer annotations from PrusaSlicer, SuperSlicer, OrcaSlicer, Bambu Studio, Cura and Simplify3D:
  feature types (`;TYPE:`, `;FEATURE:`, `; feature`), layer markers (`;LAYER_CHANGE`, `;LAYER:n`, `; layer n, Z =`),
  header and footer settings (filament and nozzle diameter, layer height, temperatures, density, cost) and
  the slicer's own time estimate. It also reads `M201/M203/M204/M205` machine limits.
- Layers come from the slicer's layer comments when the file has them. Otherwise they are detected from Z
  increases during extrusion. Z-hops do not create false layers.

**3D viewer (Three.js)**
- All moves sit in one merged `BufferGeometry`, so a few million segments still render smoothly. The layer
  range and playback position are draw-range and uniform changes, with no geometry rebuilds.
- The current layer is drawn as world-space "fat" lines about the width of the extrusion. Lower layers are dimmed.
- A layer slider (showing up to layer N), a single-layer mode, and playback/scrub through the current layer
  using the **planner's simulated time** (1x to 500x). A nozzle marker moves along the path and the matching
  G-code source line is shown.
- Colour modes: feature type, commanded feedrate, simulated average speed (shows where acceleration
  limits slow the head), volumetric flow, estimated extrusion width, and layer. Each mode has a legend.
- Optional travel moves and retraction/unretraction markers. Iso, top and front camera presets.

**Analysis**
- Print time from the planner, compared with the naive Σ L/F estimate and the slicer's estimate.
- Filament length, volume, mass and cost, with PLA/PETG/ABS/TPU presets or your own density and price.
- Layer count, first, median and range of layer heights, print dimensions, extrusion vs travel distance,
  retractions, Z-hops, arcs, feedrate statistics, volumetric flow, and estimated extrusion width.
- A per-layer time chart (click a bar to jump to that layer), a per-layer table, and a time breakdown by feature.

**Issue detection** (click an issue to jump to its layer and location)
- Moves outside a configurable build volume (origin at a corner or at the centre).
- Long travel moves without a retraction (stringing risk).
- Layer times below a threshold (cooling risk).
- Inconsistent or non-increasing layer heights.
- Too many retractions on one layer.
- Commanded feedrate above the machine's axis limits.
- Volumetric flow above the hot-end's limit.
- Possible unsupported overhangs or bridges (heuristic, see below).

**Other**
- Machine presets (generic Marlin/Ender-3, Prusa MK3S-like classic jerk, fast CoreXY). Every limit can be
  edited, and changes re-run the planner in the background.
- Export the analysis summary as JSON and the per-layer table as CSV.
- Keyboard shortcuts (`↑/↓` layer, `←/→` step, `Space` play, `S/T/R` toggles, `1-6` colour modes, `F` fit, `O` open).
- An **About** dialog that explains the time-estimation maths.
- Settings are saved in `localStorage`.

## Running it

Requires Node.js 18 or later.

```bash
npm install
npm run dev        # http://localhost:5173
npm test           # Vitest unit + integration tests
npm run build      # type-check + static build into dist/
npm run preview    # serve the production build locally
npm run sample     # regenerate public/samples/calibration-block.gcode
```

The production build uses a relative base (`base: './'`), so you can host `dist/` from any sub-path, for
example GitHub Pages. Append `?sample` to the URL to open the demo print straight away.

## How the print-time estimate works

The naive estimate `Σ L / F` assumes the head moves at the commanded feedrate for the whole of every move.
Real firmware accelerates, cruises and decelerates, and has to slow down at corners. On prints with many short
segments the naive figure can be 20–50% too low. This tool runs a planner modelled on Marlin's:

1. **Block limits.** Each move has length `L` and unit vector `u = (Δx, Δy, Δz, Δe) / L`.
   - Cruise speed: `v_nom = min(F, v_max,a / |u_a|)` over all axes `a ∈ {X, Y, Z, E}`.
   - Acceleration: `a = min(a_base, a_max,a / |u_a|)`, where `a_base` is the print, travel or retract
     acceleration (`M204 P/T/R`).
2. **Junction speed** between consecutive moves:
   - *Junction deviation* (Marlin 2 default): with `cos θ = −u₁·u₂`,
     `R = δ·sin(θ/2) / (1 − sin(θ/2))` and `v_j = √(a·R)`.
   - *Classic jerk*: `v_j = min_a J_a / |u₁,a − u₂,a|`.
   - Collinear moves keep full speed. A reversal forces a stop.
3. **Look-ahead.** A backward pass enforces `v_entry,i ≤ √(v_entry,i+1² + 2·a·L)`, so the head can always
   stop in time. A forward pass enforces `v_entry,i+1 ≤ √(v_entry,i² + 2·a·L)`, so each speed can actually be reached.
4. **Trapezoid time.** `d_acc = (v_nom² − v_i²)/2a` and `d_dec = (v_nom² − v_f²)/2a`.
   - If `d_acc + d_dec ≤ L`: `t = (v_nom − v_i)/a + (v_nom − v_f)/a + (L − d_acc − d_dec)/v_nom`.
   - Otherwise the block never reaches cruise speed and the profile is a triangle with
     `v_p = √(a·L + (v_i² + v_f²)/2)`.

**Worked example** (this is also a unit test): a 100 mm move at F6000 (100 mm/s) with a = 1000 mm/s², from
rest to rest. The head accelerates for 0.1 s over 5 mm, cruises 90 mm in 0.9 s, then brakes for 0.1 s, giving
**1.1 s**. The naive estimate is 1.0 s.

Other derived quantities:
- **Extrusion width** uses the Slic3r bead model `A = (w − h)·h + π·h²/4`, with `A = Δe·A_filament / L`.
- **Volumetric flow** is `A · v_nom` in mm³/s.
- **Overhang heuristic.** Each layer's beads are rasterised onto a grid with cell size equal to the nozzle
  diameter. A point on the next layer counts as supported if there is a bead below it within one cell, or if
  beads below enclose it on all four sides within a configurable bridging span (for example, infill between walls).

## Project structure

```
src/
  core/                 pure TypeScript, no DOM; unit-tested
    types.ts            data model (struct-of-arrays typed arrays), flags, feature categories
    parser.ts           streaming byte-level G-code parser
    features.ts         slicer feature-label mapping
    planner.ts          trapezoidal motion planner + machine presets
    analysis.ts         statistics, per-layer/per-feature aggregation, material usage
    issues.ts           rule-based issue detection incl. overhang heuristic
  worker/
    parse.worker.ts     runs parser/planner/analysis off the main thread
    protocol.ts         typed worker messages
  render/
    viewer.ts           Three.js scene, merged geometry, custom shader, fat-line current layer
    colors.ts           colour modes and legends
  ui/                   panels, layer-time chart, settings, export, about text
  main.ts               app state, events, playback
tests/                  Vitest: parser, planner/analysis/issues, bundled-sample integration
scripts/generate-sample.mjs   generates the demo G-code
public/samples/         bundled sample print
```

## Limitations

- **Time estimate.** The look-ahead is unlimited, whereas firmware buffers 16–32 blocks. There is no
  S-curve acceleration, no Klipper input-shaper or pressure-advance effect, and no time for heating or homing.
  Firmware retraction (`G10/G11`) is not timed. Expect results within roughly 5–10% of reality with correct
  machine limits, and worse with wrong ones.
- **Klipper.** Macros such as `SET_VELOCITY_LIMIT` are ignored. Enter Klipper limits in Settings instead.
- **Spiral vase without layer comments.** If a spiral-vase file has no slicer layer comments, Z-based
  detection treats every Z step as a new layer.
- **Overhang detection** is a 2D raster heuristic, not a geometric analysis. It can miss overhangs smaller than
  about one nozzle width, and it can flag intentional bridges (those labelled by the slicer are reported as Info).
- **Performance.** A rough check in Node used a 105 MB file made by repeating the sample (7.5 M moves,
  36,000 layers). Parsing took about 1.3 s, the planner plus analysis about 1.3 s, and the issue checks about
  6.6 s, mostly the overhang raster. In the browser all of this runs in the worker behind a progress overlay.
- **Memory.** Very large files (several million moves) need a few hundred MB of browser memory. Byte offsets
  are 32-bit, so files are limited to 4 GB.
- Only the XY plane (`G17`) is supported for arcs, and the parser assumes a single extruder.
- The bundled sample is synthetic: it is generated by a script, not by a real slicer.

## Tech

Vite · TypeScript (strict) · Three.js · Vitest. No backend, no UI framework.
