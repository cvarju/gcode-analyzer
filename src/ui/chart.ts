// Per-layer time bar chart on a 2D canvas, with hover tooltip and click-to-jump.

import type { LayerStat } from '../core/analysis';
import { fmtDuration } from './format';

const INK2 = '#9c9c9c';
const GRID = '#303030';
const AXIS = '#474747';
const SERIES = '#338ced';
const CURRENT = '#cce3fd';
const WARN = '#fbb315';

export class LayerTimeChart {
  private canvas: HTMLCanvasElement;
  private tip: HTMLDivElement;
  private layers: LayerStat[] = [];
  private threshold = 0;
  private current = -1;
  private hover = -1;
  private plot = { x: 0, y: 0, w: 0, h: 0, max: 1 };
  private ro: ResizeObserver;

  constructor(private host: HTMLElement, private onSelect: (layer: number) => void) {
    host.classList.add('chart-host');
    this.canvas = document.createElement('canvas');
    this.canvas.setAttribute('role', 'img');
    this.canvas.setAttribute('aria-label', 'Print time per layer');
    this.tip = document.createElement('div');
    this.tip.className = 'chart-tip';
    host.append(this.canvas, this.tip);
    this.ro = new ResizeObserver(() => this.draw());
    this.ro.observe(host);
    this.canvas.addEventListener('mousemove', (e) => this.onMove(e));
    this.canvas.addEventListener('mouseleave', () => {
      this.hover = -1;
      this.tip.style.display = 'none';
      this.draw();
    });
    this.canvas.addEventListener('click', (e) => {
      const l = this.layerAt(e);
      if (l >= 0) this.onSelect(l);
    });
  }

  setData(layers: LayerStat[], threshold: number) {
    this.layers = layers;
    this.threshold = threshold;
    this.draw();
  }

  setCurrent(layer: number) {
    if (layer === this.current) return;
    this.current = layer;
    this.draw();
  }

  private layerAt(e: MouseEvent): number {
    const r = this.canvas.getBoundingClientRect();
    const x = e.clientX - r.left;
    const { x: px, w } = this.plot;
    if (x < px - 2 || x > px + w + 2 || !this.layers.length) return -1;
    return Math.min(this.layers.length - 1, Math.max(0, Math.floor(((x - px) / w) * this.layers.length)));
  }

  private onMove(e: MouseEvent) {
    const l = this.layerAt(e);
    if (l !== this.hover) {
      this.hover = l;
      this.draw();
    }
    if (l < 0) {
      this.tip.style.display = 'none';
      return;
    }
    const L = this.layers[l];
    this.tip.innerHTML = `<b>Layer ${l + 1}</b> · Z ${L.z.toFixed(2)} mm<br>${fmtDuration(L.time)}`;
    this.tip.style.display = 'block';
    const r = this.host.getBoundingClientRect();
    const cx = e.clientX - r.left;
    const tw = this.tip.offsetWidth;
    this.tip.style.left = `${Math.min(r.width - tw - 4, Math.max(4, cx + 12))}px`;
    this.tip.style.top = `8px`;
  }

  private niceStep(max: number, ticks: number) {
    const raw = max / ticks;
    const mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const n = raw / mag;
    return (n < 1.5 ? 1 : n < 3 ? 2 : n < 7 ? 5 : 10) * mag;
  }

  draw() {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const W = this.host.clientWidth;
    const H = this.host.clientHeight;
    if (W <= 0 || H <= 0) return;
    this.canvas.width = W * dpr;
    this.canvas.height = H * dpr;
    this.canvas.style.width = `${W}px`;
    this.canvas.style.height = `${H}px`;
    const g = this.canvas.getContext('2d')!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    g.font = '11px system-ui, -apple-system, "Segoe UI", sans-serif';
    const n = this.layers.length;
    if (!n) return;
    let max = 0;
    for (const L of this.layers) max = Math.max(max, L.time);
    max = Math.max(max, this.threshold * 1.15, 1);
    const step = this.niceStep(max, 4);
    max = Math.ceil(max / step) * step;
    const left = 44,
      right = 8,
      top = 10,
      bottom = 22;
    const pw = W - left - right,
      ph = H - top - bottom;
    this.plot = { x: left, y: top, w: pw, h: ph, max };

    // grid + y ticks
    g.textAlign = 'right';
    g.textBaseline = 'middle';
    for (let v = 0; v <= max + 1e-9; v += step) {
      const y = top + ph - (v / max) * ph;
      g.strokeStyle = v === 0 ? AXIS : GRID;
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(left, Math.round(y) + 0.5);
      g.lineTo(left + pw, Math.round(y) + 0.5);
      g.stroke();
      g.fillStyle = INK2;
      g.fillText(v >= 60 ? `${(v / 60).toFixed(v % 60 ? 1 : 0)}m` : `${v}s`, left - 6, y);
    }
    // x ticks
    g.textAlign = 'center';
    g.textBaseline = 'top';
    const xStep = Math.max(1, this.niceStep(n, 5));
    for (let l = 0; l < n; l += xStep) {
      const x = left + ((l + 0.5) / n) * pw;
      g.fillStyle = INK2;
      g.fillText(String(l + 1), x, top + ph + 6);
    }

    // bars: 2px gap when there is room, solid columns otherwise
    const bw = pw / n;
    const gap = bw > 6 ? 2 : bw > 3 ? 1 : 0;
    const radius = bw - gap > 8 ? 4 : 0;
    for (let l = 0; l < n; l++) {
      const t = this.layers[l].time;
      const bh = (t / max) * ph;
      const x = left + l * bw + gap / 2;
      const y = top + ph - bh;
      const w = Math.max(0.6, bw - gap);
      g.fillStyle = l === this.current ? CURRENT : SERIES;
      g.globalAlpha = l === this.hover || l === this.current || this.hover < 0 ? 1 : 0.75;
      if (radius && bh > radius) {
        g.beginPath();
        g.moveTo(x, top + ph);
        g.lineTo(x, y + radius);
        g.quadraticCurveTo(x, y, x + radius, y);
        g.lineTo(x + w - radius, y);
        g.quadraticCurveTo(x + w, y, x + w, y + radius);
        g.lineTo(x + w, top + ph);
        g.closePath();
        g.fill();
      } else g.fillRect(x, y, w, bh);
    }
    g.globalAlpha = 1;

    // min-layer-time threshold
    if (this.threshold > 0) {
      const y = Math.round(top + ph - (this.threshold / max) * ph) + 0.5;
      g.strokeStyle = WARN;
      g.setLineDash([4, 3]);
      g.beginPath();
      g.moveTo(left, y);
      g.lineTo(left + pw, y);
      g.stroke();
      g.setLineDash([]);
      const label = `min layer time ${this.threshold}s`;
      const lw = g.measureText(label).width + 8;
      const ly = Math.max(top + 14, y - 3);
      g.fillStyle = 'rgba(25,25,25,0.9)';
      g.fillRect(left + pw - lw, ly - 13, lw, 14);
      g.fillStyle = INK2;
      g.textAlign = 'right';
      g.textBaseline = 'bottom';
      g.fillText(label, left + pw - 4, ly);
    }
  }

  dispose() {
    this.ro.disconnect();
  }
}
