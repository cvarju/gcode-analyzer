// Three.js toolpath viewer.
//
// Rendering strategy for large files:
//  * Every move is one line segment in a single merged BufferGeometry
//    (positions Float32, colours Uint8 normalised, kind Uint8). Layers are
//    contiguous in move order, so "show up to layer N" and the playback
//    head are just drawRange changes - no geometry rebuilds.
//  * A tiny custom shader uses gl_VertexID to dim layers below the current
//    one and to hide travel/extrusion selectively, again without rebuilds.
//  * Only the current layer is drawn as wide, world-unit "fat" lines
//    (LineSegments2), rebuilt when the layer changes.

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { F_DWELL, F_EXTRUDE, F_HOME, F_RETRACT, F_TRAVEL, F_UNRETRACT, ParsedGcode } from '../core/types';

export interface ViewState {
  layer: number;
  singleLayer: boolean;
  /** exclusive move index up to which the current layer is drawn */
  playEnd: number;
  showTravel: boolean;
  showRetracts: boolean;
  dimLower: boolean;
}

export interface BedConfig {
  x: number;
  y: number;
  z: number;
  originCenter: boolean;
}

const KIND_EXTRUDE = 0,
  KIND_TRAVEL = 1,
  KIND_HIDDEN = 2;

const vertexShader = /* glsl */ `
  attribute vec3 aColor;
  attribute float aKind;
  uniform int uDimBefore;
  uniform int uOverlayFrom;
  uniform float uShowTravel;
  uniform float uDim;
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    int vid = gl_VertexID;
    bool hide = aKind > 1.5;
    if (aKind > 0.5 && aKind < 1.5) {
      // travel is only drawn for the current layer
      hide = hide || uShowTravel < 0.5 || vid < uDimBefore;
      vAlpha = 0.45;
    } else {
      // current-layer extrusion is drawn by the fat-line overlay instead
      hide = hide || vid >= uOverlayFrom;
      vAlpha = 1.0;
    }
    vColor = aColor;
    if (aKind < 0.5 && vid < uDimBefore) vColor *= uDim;
    gl_Position = hide ? vec4(2.0, 2.0, 2.0, 1.0) : projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;
const fragmentShader = /* glsl */ `
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    gl_FragColor = vec4(vColor, vAlpha);
  }
`;

export class Viewer {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  readonly controls: OrbitControls;
  private container: HTMLElement;
  private needsRender = true;
  private raf = 0;
  private resizeObs: ResizeObserver;

  private parsed: ParsedGcode | null = null;
  private colors: Uint8Array | null = null;
  private pathGeom: THREE.BufferGeometry | null = null;
  private pathMat: THREE.ShaderMaterial;
  private pathObj: THREE.LineSegments | null = null;
  private colorAttr: THREE.BufferAttribute | null = null;

  private overlay: LineSegments2 | null = null;
  private overlayMat: LineMaterial;
  private overlayMoves: Uint32Array = new Uint32Array(0);
  private overlayLayer = -1;

  private retractPts: THREE.Points | null = null;
  private retractMoves: Uint32Array = new Uint32Array(0);
  private bed = new THREE.Group();
  private nozzle: THREE.Group;
  private state: ViewState = { layer: 0, singleLayer: false, playEnd: 0, showTravel: false, showRetracts: false, dimLower: true };
  lineWidth = 0.45;

  constructor(container: HTMLElement) {
    this.container = container;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setClearColor(0x0b0b0b, 1);
    container.appendChild(this.renderer.domElement);

    this.camera = new THREE.PerspectiveCamera(40, 1, 0.1, 10000);
    this.camera.up.set(0, 0, 1);
    this.camera.position.set(-120, -160, 180);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.12;
    this.controls.screenSpacePanning = true;
    this.controls.addEventListener('change', () => (this.needsRender = true));

    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x303030, 2.2));
    const dir = new THREE.DirectionalLight(0xffffff, 1.5);
    dir.position.set(-1, -2, 3);
    this.scene.add(dir);
    this.scene.add(this.bed);

    this.pathMat = new THREE.ShaderMaterial({
      vertexShader,
      fragmentShader,
      transparent: true,
      uniforms: {
        uDimBefore: { value: 0 },
        uOverlayFrom: { value: 0 },
        uShowTravel: { value: 0 },
        uDim: { value: 0.5 },
      },
    });
    this.overlayMat = new LineMaterial({ vertexColors: true, worldUnits: true, linewidth: this.lineWidth, alphaToCoverage: false });

    // nozzle marker: downward cone with a ring
    this.nozzle = new THREE.Group();
    const cone = new THREE.Mesh(
      new THREE.ConeGeometry(0.9, 2.5, 24),
      new THREE.MeshStandardMaterial({ color: 0xf2a600, metalness: 0.4, roughness: 0.35, emissive: 0x3a2800 }),
    );
    cone.rotation.x = -Math.PI / 2; // tip along -Z
    cone.position.z = 1.25;
    this.nozzle.add(cone);
    const body = new THREE.Mesh(
      new THREE.CylinderGeometry(1.6, 1.6, 3, 24),
      new THREE.MeshStandardMaterial({ color: 0x9aa4b2, metalness: 0.6, roughness: 0.3 }),
    );
    body.rotation.x = Math.PI / 2;
    body.position.z = 4;
    this.nozzle.add(body);
    this.nozzle.visible = false;
    this.scene.add(this.nozzle);

    this.resizeObs = new ResizeObserver(() => this.resize());
    this.resizeObs.observe(container);
    this.resize();
    this.setBed({ x: 220, y: 220, z: 250, originCenter: false });
    this.loop();
  }

  private loop = () => {
    this.raf = requestAnimationFrame(this.loop);
    const moved = this.controls.update();
    if (moved || this.needsRender) {
      this.needsRender = false;
      this.renderer.render(this.scene, this.camera);
    }
  };

  requestRender() {
    this.needsRender = true;
  }

  private resize() {
    const w = Math.max(1, this.container.clientWidth);
    const h = Math.max(1, this.container.clientHeight);
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.overlayMat.resolution.set(w, h);
    this.needsRender = true;
  }

  setBed(cfg: BedConfig) {
    this.bed.clear();
    const x0 = cfg.originCenter ? -cfg.x / 2 : 0;
    const y0 = cfg.originCenter ? -cfg.y / 2 : 0;
    const plate = new THREE.Mesh(
      new THREE.PlaneGeometry(cfg.x, cfg.y),
      new THREE.MeshBasicMaterial({ color: 0x15181d, side: THREE.DoubleSide }),
    );
    plate.position.set(x0 + cfg.x / 2, y0 + cfg.y / 2, -0.05);
    this.bed.add(plate);

    const minor: number[] = [];
    const major: number[] = [];
    for (let x = 0; x <= cfg.x + 1e-6; x += 10) (x % 50 === 0 ? major : minor).push(x0 + x, y0, 0, x0 + x, y0 + cfg.y, 0);
    for (let y = 0; y <= cfg.y + 1e-6; y += 10) (y % 50 === 0 ? major : minor).push(x0, y0 + y, 0, x0 + cfg.x, y0 + y, 0);
    const mk = (arr: number[], color: number, opacity: number) => {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
      return new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color, transparent: true, opacity }));
    };
    this.bed.add(mk(minor, 0x2a2f38, 1));
    this.bed.add(mk(major, 0x3b4350, 1));
    // build volume outline
    const box = new THREE.Box3(new THREE.Vector3(x0, y0, 0), new THREE.Vector3(x0 + cfg.x, y0 + cfg.y, cfg.z));
    const helper = new THREE.Box3Helper(box, new THREE.Color(0x2a2f38));
    this.bed.add(helper);
    // axis indicator at the machine origin
    const ox = cfg.originCenter ? 0 : 0;
    const axes = [
      [ox, ox, 0, ox + 20, ox, 0, 0xeb6263],
      [ox, ox, 0, ox, ox + 20, 0, 0x0aac23],
      [ox, ox, 0, ox, ox, 20, 0x338ced],
    ] as const;
    for (const a of axes) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute([a[0], a[1], a[2], a[3], a[4], a[5]], 3));
      this.bed.add(new THREE.Line(g, new THREE.LineBasicMaterial({ color: a[6] })));
    }
    this.needsRender = true;
  }

  /** Build the merged toolpath geometry for a new file. */
  setData(p: ParsedGcode) {
    this.clearData();
    this.parsed = p;
    const n = p.moveCount;
    const positions = new Float32Array(n * 6);
    for (let i = 0; i < n; i++) {
      const o = i * 6;
      positions[o] = p.pos[3 * i];
      positions[o + 1] = p.pos[3 * i + 1];
      positions[o + 2] = p.pos[3 * i + 2];
      positions[o + 3] = p.pos[3 * i + 3];
      positions[o + 4] = p.pos[3 * i + 4];
      positions[o + 5] = p.pos[3 * i + 5];
    }
    const kinds = new Uint8Array(n * 2);
    for (let i = 0; i < n; i++) {
      const f = p.flags[i];
      let k = KIND_HIDDEN;
      if (f & F_EXTRUDE) k = KIND_EXTRUDE;
      else if (f & F_TRAVEL && !(f & (F_HOME | F_DWELL))) k = KIND_TRAVEL;
      kinds[2 * i] = k;
      kinds[2 * i + 1] = k;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    this.colorAttr = new THREE.BufferAttribute(new Uint8Array(n * 6), 3, true);
    g.setAttribute('aColor', this.colorAttr);
    g.setAttribute('aKind', new THREE.BufferAttribute(kinds, 1));
    g.computeBoundingSphere();
    this.pathGeom = g;
    this.pathObj = new THREE.LineSegments(g, this.pathMat);
    this.pathObj.frustumCulled = false;
    this.scene.add(this.pathObj);
    this.overlayLayer = -1;
    this.needsRender = true;
  }

  clearData() {
    if (this.pathObj) {
      this.scene.remove(this.pathObj);
      this.pathGeom?.dispose();
    }
    this.removeOverlay();
    this.pathObj = null;
    this.pathGeom = null;
    this.parsed = null;
    this.colors = null;
    this.nozzle.visible = false;
  }

  /** per-move RGB colours (3 bytes per move) */
  setColors(colors: Uint8Array) {
    this.colors = colors;
    if (!this.colorAttr) return;
    const arr = this.colorAttr.array as Uint8Array;
    const n = colors.length / 3;
    for (let i = 0; i < n; i++) {
      const o = i * 6,
        c = i * 3;
      arr[o] = arr[o + 3] = colors[c];
      arr[o + 1] = arr[o + 4] = colors[c + 1];
      arr[o + 2] = arr[o + 5] = colors[c + 2];
    }
    this.colorAttr.needsUpdate = true;
    this.overlayLayer = -1; // force rebuild with new colours
    this.applyState();
  }

  setLineWidth(w: number) {
    this.lineWidth = w;
    this.overlayMat.linewidth = w;
    this.needsRender = true;
  }

  setView(s: Partial<ViewState>) {
    this.state = { ...this.state, ...s };
    this.applyState();
  }

  private layerRange(l: number): [number, number] {
    const p = this.parsed!;
    const s = p.layerStart[l] ?? 0;
    const e = l + 1 < p.layerStart.length ? p.layerStart[l + 1] : p.moveCount;
    return [s, e];
  }

  private applyState() {
    const p = this.parsed;
    if (!p || !this.pathGeom) return;
    const st = this.state;
    const [ls, le] = this.layerRange(st.layer);
    const playEnd = Math.min(le, Math.max(ls, st.playEnd));
    const from = st.singleLayer ? ls : 0;
    this.pathGeom.setDrawRange(from * 2, (playEnd - from) * 2);
    const u = this.pathMat.uniforms;
    u.uDimBefore.value = ls * 2;
    u.uOverlayFrom.value = ls * 2;
    u.uShowTravel.value = st.showTravel ? 1 : 0;
    u.uDim.value = st.dimLower ? 0.42 : 1.0;

    if (this.overlayLayer !== st.layer) this.buildOverlay(st.layer);
    if (this.overlay) {
      // number of overlay segments whose move index < playEnd
      const arr = this.overlayMoves;
      let lo = 0,
        hi = arr.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (arr[mid] < playEnd) lo = mid + 1;
        else hi = mid;
      }
      (this.overlay.geometry as LineSegmentsGeometry).instanceCount = lo;
    }
    if (this.retractPts) {
      this.retractPts.visible = st.showRetracts;
      const arr = this.retractMoves;
      let k = 0;
      while (k < arr.length && arr[k] < playEnd) k++;
      this.retractPts.geometry.setDrawRange(0, k);
    }
    this.needsRender = true;
  }

  private removeOverlay() {
    if (this.overlay) {
      this.scene.remove(this.overlay);
      this.overlay.geometry.dispose();
      this.overlay = null;
    }
    if (this.retractPts) {
      this.scene.remove(this.retractPts);
      this.retractPts.geometry.dispose();
      (this.retractPts.material as THREE.Material).dispose();
      this.retractPts = null;
    }
  }

  private buildOverlay(layer: number) {
    this.removeOverlay();
    this.overlayLayer = layer;
    const p = this.parsed;
    if (!p) return;
    const [s, e] = this.layerRange(layer);
    let count = 0;
    for (let i = s; i < e; i++) if (p.flags[i] & F_EXTRUDE) count++;
    const pos = new Float32Array(count * 6);
    const col = new Float32Array(count * 6);
    const moves = new Uint32Array(count);
    const c = this.colors;
    let k = 0;
    for (let i = s; i < e; i++) {
      if (!(p.flags[i] & F_EXTRUDE)) continue;
      for (let j = 0; j < 6; j++) pos[k * 6 + j] = p.pos[3 * i + j];
      const r = c ? c[3 * i] / 255 : 0.8,
        g = c ? c[3 * i + 1] / 255 : 0.8,
        b = c ? c[3 * i + 2] / 255 : 0.8;
      col[k * 6] = col[k * 6 + 3] = r;
      col[k * 6 + 1] = col[k * 6 + 4] = g;
      col[k * 6 + 2] = col[k * 6 + 5] = b;
      moves[k] = i;
      k++;
    }
    this.overlayMoves = moves;
    if (count > 0) {
      const geom = new LineSegmentsGeometry();
      geom.setPositions(pos);
      geom.setColors(col);
      this.overlay = new LineSegments2(geom, this.overlayMat);
      this.overlay.frustumCulled = false;
      this.scene.add(this.overlay);
    }

    // retraction / unretraction markers
    const pts: number[] = [];
    const pcol: number[] = [];
    const rmoves: number[] = [];
    let wasRetracted = false;
    for (let i = s; i < e; i++) {
      const f = p.flags[i];
      if (f & F_RETRACT && !wasRetracted) {
        pts.push(p.pos[3 * i + 3], p.pos[3 * i + 4], p.pos[3 * i + 5]);
        pcol.push(0.92, 0.38, 0.39);
        rmoves.push(i);
        wasRetracted = true;
      } else if (f & F_UNRETRACT || (f & F_EXTRUDE && wasRetracted)) {
        if (f & F_UNRETRACT) {
          pts.push(p.pos[3 * i + 3], p.pos[3 * i + 4], p.pos[3 * i + 5]);
          pcol.push(0.04, 0.67, 0.14);
          rmoves.push(i);
        }
        wasRetracted = false;
      }
    }
    this.retractMoves = Uint32Array.from(rmoves);
    if (pts.length) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
      g.setAttribute('color', new THREE.Float32BufferAttribute(pcol, 3));
      this.retractPts = new THREE.Points(g, new THREE.PointsMaterial({ size: 7, sizeAttenuation: false, vertexColors: true, depthTest: false }));
      this.retractPts.renderOrder = 2;
      this.retractPts.frustumCulled = false;
      this.scene.add(this.retractPts);
    }
  }

  setNozzle(x: number, y: number, z: number, visible: boolean) {
    this.nozzle.visible = visible;
    this.nozzle.position.set(x, y, z);
    this.needsRender = true;
  }

  /** Frame a box with the camera from an isometric-ish, top or front direction. */
  frame(min: THREE.Vector3, max: THREE.Vector3, view: 'iso' | 'top' | 'front' | 'side' = 'iso') {
    const center = new THREE.Vector3().addVectors(min, max).multiplyScalar(0.5);
    const size = new THREE.Vector3().subVectors(max, min);
    const radius = Math.max(10, size.length() / 2);
    const dist = radius / Math.sin(THREE.MathUtils.degToRad(this.camera.fov / 2)) * 1.05;
    const dirs = {
      iso: new THREE.Vector3(-0.55, -0.9, 0.75),
      top: new THREE.Vector3(0, -0.001, 1),
      front: new THREE.Vector3(0, -1, 0.08),
      side: new THREE.Vector3(1, 0, 0.08),
    };
    const d = dirs[view].normalize();
    this.camera.position.copy(center).addScaledVector(d, dist);
    this.camera.near = Math.max(0.05, dist / 1000);
    this.camera.far = dist * 50;
    this.camera.updateProjectionMatrix();
    this.controls.target.copy(center);
    this.controls.update();
    this.needsRender = true;
  }

  screenshot(): string {
    this.renderer.render(this.scene, this.camera);
    return this.renderer.domElement.toDataURL('image/png');
  }

  dispose() {
    cancelAnimationFrame(this.raf);
    this.resizeObs.disconnect();
    this.clearData();
    this.renderer.dispose();
  }
}
