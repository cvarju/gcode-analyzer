export const ABOUT_HTML = /* html */ `
<h2>About this tool</h2>
<p>
  A browser-only G-code analyzer and toolpath visualizer. Files are read locally in a Web Worker and never
  leave your machine. The parser, motion planner and analysis are plain TypeScript modules with unit tests;
  the viewer is Three.js.
</p>

<h3>Why the time estimate is not just distance / feedrate</h3>
<p>
  A printer never moves at the commanded feedrate <i>F</i> for a whole move: it accelerates from the
  previous junction speed, cruises, then decelerates for the next corner. On short segments (curves,
  infill, small parts) it may never reach <i>F</i> at all. The naive estimate <code>&Sigma; L / F</code>
  therefore usually underestimates print time by 20-50%. This tool runs a Marlin-style trapezoidal motion
  planner over every move instead.
</p>

<h3>1. Block limits</h3>
<p>Each move is a block with length <i>L</i> and unit direction <b>u</b> = (&Delta;x, &Delta;y, &Delta;z, &Delta;e) / L.</p>
<div class="eq">v<sub>nom</sub> = min( F, &nbsp;v<sub>max,a</sub> / |u<sub>a</sub>| ) &nbsp;&nbsp;over axes a &isin; {X, Y, Z, E}</div>
<div class="eq">a = min( a<sub>base</sub>, &nbsp;a<sub>max,a</sub> / |u<sub>a</sub>| )</div>
<p>
  where <i>a<sub>base</sub></i> is the print, travel or retract acceleration (M204 P / T / R). A 45&deg; XZ move
  is therefore limited by the slow Z axis even though only 71% of its motion is in Z.
</p>

<h3>2. Junction speed</h3>
<p><b>Junction deviation</b> (Marlin 2.x default). With &theta; the angle between consecutive moves
  (cos &theta; = &minus;<b>u</b><sub>1</sub>&middot;<b>u</b><sub>2</sub>), the planner fits a virtual circle that deviates
  &delta; (M205 J) from the corner:</p>
<div class="eq">R = &delta; &middot; sin(&theta;/2) / (1 &minus; sin(&theta;/2)), &nbsp;&nbsp; v<sub>junction</sub> = &radic;(a &middot; R)</div>
<p><b>Classic jerk</b> (Marlin 1.x / Prusa). The instantaneous velocity change on every axis must stay below its jerk
  limit: <span class="eq-inline">v<sub>junction</sub> = min<sub>a</sub> J<sub>a</sub> / |u<sub>1,a</sub> &minus; u<sub>2,a</sub>|</span>.
  Collinear moves join at full speed; a 180&deg; reversal forces a stop.</p>

<h3>3. Look-ahead (backward + forward passes)</h3>
<p>Entry speeds start at the junction limit and are then made physically reachable:</p>
<div class="eq">backward: &nbsp; v<sub>entry,i</sub> &le; &radic;( v<sub>entry,i+1</sub><sup>2</sup> + 2 a<sub>i</sub> L<sub>i</sub> ) &nbsp;&nbsp; (can still stop in time)</div>
<div class="eq">forward: &nbsp; v<sub>entry,i+1</sub> &le; &radic;( v<sub>entry,i</sub><sup>2</sup> + 2 a<sub>i</sub> L<sub>i</sub> ) &nbsp;&nbsp; (can actually get there)</div>

<h3>4. Trapezoid time per block</h3>
<p>With entry speed v<sub>i</sub>, exit speed v<sub>f</sub> and cruise speed v<sub>nom</sub>:</p>
<div class="eq">d<sub>acc</sub> = (v<sub>nom</sub><sup>2</sup> &minus; v<sub>i</sub><sup>2</sup>) / 2a, &nbsp;&nbsp; d<sub>dec</sub> = (v<sub>nom</sub><sup>2</sup> &minus; v<sub>f</sub><sup>2</sup>) / 2a</div>
<div class="eq">if d<sub>acc</sub> + d<sub>dec</sub> &le; L: &nbsp; t = (v<sub>nom</sub> &minus; v<sub>i</sub>)/a + (v<sub>nom</sub> &minus; v<sub>f</sub>)/a + (L &minus; d<sub>acc</sub> &minus; d<sub>dec</sub>) / v<sub>nom</sub></div>
<div class="eq">else (triangle): &nbsp; v<sub>p</sub> = &radic;( aL + (v<sub>i</sub><sup>2</sup> + v<sub>f</sub><sup>2</sup>)/2 ), &nbsp; t = (v<sub>p</sub> &minus; v<sub>i</sub>)/a + (v<sub>p</sub> &minus; v<sub>f</sub>)/a</div>
<p>Worked example (also a unit test): 100 mm at F6000 (100 mm/s) with a = 1000 mm/s&sup2; from rest to rest
  spends 0.1 s and 5 mm accelerating, 0.9 s cruising 90 mm and 0.1 s braking: <b>1.1 s</b>, versus 1.0 s naive.</p>

<h3>Other derived quantities</h3>
<ul>
  <li><b>Filament</b>: sum of positive E deltas (absolute/relative E, G92 resets and retractions handled).
    Volume = length &middot; &pi;d&sup2;/4; mass = volume &middot; &rho;.</li>
  <li><b>Extrusion width</b>: bead cross-section A = &Delta;e &middot; A<sub>filament</sub> / L, using the
    Slic3r bead model A = (w &minus; h)h + &pi;h&sup2;/4, solved for w with h = layer height.</li>
  <li><b>Volumetric flow</b>: A &middot; v<sub>nom</sub> (mm&sup3;/s) - compare with your hot-end's melt limit
    (~15 mm&sup3;/s for a V6-class hot-end).</li>
  <li><b>Overhangs</b>: each layer's extrusion is rasterised onto a grid with cell size = nozzle diameter. A point on
    the next layer counts as supported if a bead below is within one cell, or if beads below enclose it on all
    four sides within the bridging distance (infill spanning between walls).</li>
</ul>

<h3>Known simplifications</h3>
<ul>
  <li>Unlimited look-ahead (real firmware uses a 16-32 block buffer), no S-curve acceleration, no Klipper
    pressure-advance / input-shaper timing, no heating time, homing is not timed.</li>
  <li>Layers come from slicer layer comments if present, otherwise from Z changes while extruding.</li>
</ul>

<h3>Keyboard shortcuts</h3>
<table class="kbd-table">
  <tr><td><kbd>&uarr;</kbd> / <kbd>&darr;</kbd></td><td>Layer up / down (<kbd>Shift</kbd> = 10)</td></tr>
  <tr><td><kbd>Home</kbd> / <kbd>End</kbd></td><td>First / last layer</td></tr>
  <tr><td><kbd>&larr;</kbd> / <kbd>&rarr;</kbd></td><td>Step playback one move (<kbd>Shift</kbd> = 10)</td></tr>
  <tr><td><kbd>Space</kbd></td><td>Play / pause</td></tr>
  <tr><td><kbd>S</kbd></td><td>Toggle single-layer mode</td></tr>
  <tr><td><kbd>T</kbd> / <kbd>R</kbd></td><td>Toggle travel moves / retraction markers</td></tr>
  <tr><td><kbd>1</kbd>-<kbd>6</kbd></td><td>Colour mode</td></tr>
  <tr><td><kbd>F</kbd></td><td>Fit view to part</td></tr>
  <tr><td><kbd>O</kbd></td><td>Open file</td></tr>
</table>
`;
