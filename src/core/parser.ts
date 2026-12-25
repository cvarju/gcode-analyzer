// Streaming, byte-level G-code parser. Pure TypeScript, no DOM.
//
// Bytes are scanned directly (no per-line string allocation) so that 100 MB+
// files parse in a few seconds inside a Web Worker. Only comments are decoded
// to strings, and only their first 240 characters.

import { mapFeatureLabel } from './features';
import {
  F_ARC,
  F_DWELL,
  F_EXTRUDE,
  F_FWRETRACT,
  F_HOME,
  F_RETRACT,
  F_TRAVEL,
  F_UNRETRACT,
  FEATURE_UNKNOWN,
  LimitEvent,
  ParsedGcode,
  SlicerSettings,
} from './types';

const L_X = 23,
  L_Y = 24,
  L_Z = 25,
  L_E = 4,
  L_F = 5,
  L_I = 8,
  L_J = 9,
  L_R = 17,
  L_P = 15,
  L_S = 18,
  L_L = 11;

export interface ParserOptions {
  /** max length of one interpolated arc segment, mm */
  arcSegmentLength?: number;
  /** default feedrate before any F word, mm/min */
  defaultFeedMmMin?: number;
}

/** Parse "1d 2h 3m 4s" / "2h 3m" / "45m 10s" style durations to seconds. */
export function parseDuration(text: string): number | undefined {
  let total = 0;
  let found = false;
  const re = /(\d+(?:\.\d+)?)\s*(d|h|m|s)\b/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    found = true;
    const v = parseFloat(m[1]);
    const u = m[2].toLowerCase();
    total += u === 'd' ? v * 86400 : u === 'h' ? v * 3600 : u === 'm' ? v * 60 : v;
  }
  return found ? total : undefined;
}

function firstNumber(v: string): number | undefined {
  const m = /-?\d+(?:\.\d+)?/.exec(v);
  return m ? parseFloat(m[0]) : undefined;
}

export class GcodeParser {
  // ---- output storage (grown geometrically) ----
  private cap = 0;
  private n = 0;
  private pos!: Float32Array;
  private eArr!: Float32Array;
  private feedArr!: Float32Array;
  private flagArr!: Uint8Array;
  private featArr!: Uint8Array;
  private lineArr!: Uint32Array;
  private offArr!: Uint32Array;
  private dwellIdx: number[] = [];
  private dwellSec: number[] = [];
  private limitEvents: LimitEvent[] = [];
  private settings: SlicerSettings = {};

  // ---- machine state ----
  /** physical (machine) position */
  private px = 0;
  private py = 0;
  private pz = 0;
  /** G92 offsets: logical = physical - offset */
  private ox = 0;
  private oy = 0;
  private oz = 0;
  /** logical extruder position (only meaningful in absolute E) */
  private ePos = 0;
  private relAll = false; // G91
  private relE = false; // M83
  private unit = 1; // 25.4 when G20
  private feed: number; // mm/s
  private feature = FEATURE_UNKNOWN;
  private retracted = false;
  private unitsSeen = new Set<string>();
  private eModesSeen = new Set<string>();

  // ---- layer detection ----
  private layerStarts: number[] = [0];
  private layerZs: number[] = [NaN];
  private layerHasExtrusion = false;
  private layerZ = NaN;
  private lastExtrudeIdx = -1;
  private usingComments = false;

  // ---- z-hop detection ----
  private hopBaseZ = NaN;

  // ---- counters ----
  private retractions = 0;
  private unretractions = 0;
  private zHops = 0;
  private arcs = 0;
  private commandCounts = new Map<number, number>();
  private featureLabels = new Set<string>();

  // ---- line scanning ----
  private lineNo = 0;
  private byteBase = 0; // byte offset of carry[0] / next chunk start
  private carry: Uint8Array | null = null;
  private params = new Float64Array(26);
  private mask = 0;
  private numEnd = 0;
  private t0 = Date.now();

  private arcSeg: number;

  constructor(opts: ParserOptions = {}) {
    this.arcSeg = opts.arcSegmentLength ?? 0.5;
    this.feed = (opts.defaultFeedMmMin ?? 1500) / 60;
    this.allocate(1 << 14);
  }

  private allocate(cap: number) {
    const grow = <T extends Float32Array | Uint8Array | Uint32Array>(old: T | undefined, ctor: new (n: number) => T, size: number): T => {
      const a = new ctor(size);
      if (old) a.set(old.subarray(0, Math.min(old.length, size)) as never);
      return a;
    };
    this.pos = grow(this.pos, Float32Array, 3 * (cap + 1));
    this.eArr = grow(this.eArr, Float32Array, cap);
    this.feedArr = grow(this.feedArr, Float32Array, cap);
    this.flagArr = grow(this.flagArr, Uint8Array, cap);
    this.featArr = grow(this.featArr, Uint8Array, cap);
    this.lineArr = grow(this.lineArr, Uint32Array, cap);
    this.offArr = grow(this.offArr, Uint32Array, cap);
    this.cap = cap;
  }

  /** Feed a chunk of raw bytes. Lines may span chunk boundaries. */
  push(chunk: Uint8Array): void {
    let buf = chunk;
    if (this.carry) {
      buf = new Uint8Array(this.carry.length + chunk.length);
      buf.set(this.carry, 0);
      buf.set(chunk, this.carry.length);
      this.carry = null;
    }
    let s = 0;
    const len = buf.length;
    for (let i = 0; i < len; i++) {
      if (buf[i] === 10) {
        this.lineNo++;
        this.parseLine(buf, s, i, this.byteBase + s);
        s = i + 1;
      }
    }
    if (s < len) this.carry = buf.slice(s);
    this.byteBase += s;
  }

  /** Convenience for tests and small inputs. */
  pushText(text: string): void {
    this.push(new TextEncoder().encode(text));
  }

  finish(): ParsedGcode {
    if (this.carry && this.carry.length) {
      this.lineNo++;
      this.parseLine(this.carry, 0, this.carry.length, this.byteBase);
      this.byteBase += this.carry.length;
      this.carry = null;
    }
    // drop a trailing layer without extrusion (end G-code after the last layer marker)
    if (!this.layerHasExtrusion && this.layerStarts.length > 1) {
      this.layerStarts.pop();
      this.layerZs.pop();
    }
    const n = this.n;
    // fill NaN layer Zs (layers without extrusion) with the previous value
    for (let i = 0; i < this.layerZs.length; i++) {
      if (!Number.isFinite(this.layerZs[i])) this.layerZs[i] = i > 0 ? this.layerZs[i - 1] : 0;
    }
    const counts: Record<string, number> = {};
    this.commandCounts.forEach((v, k) => {
      const letter = String.fromCharCode(Math.floor(k / 100000));
      const num = (k % 100000) / 10;
      counts[letter + num] = v;
    });
    const modeOf = (s: Set<string>, a: string, b: string) => (s.size > 1 ? 'mixed' : s.has(b) ? b : a);
    return {
      moveCount: n,
      pos: this.pos.slice(0, 3 * (n + 1)),
      e: this.eArr.slice(0, n),
      feed: this.feedArr.slice(0, n),
      flags: this.flagArr.slice(0, n),
      feature: this.featArr.slice(0, n),
      line: this.lineArr.slice(0, n),
      byteOffset: this.offArr.slice(0, n),
      dwellIndex: Uint32Array.from(this.dwellIdx),
      dwellSeconds: Float32Array.from(this.dwellSec),
      layerStart: Uint32Array.from(this.layerStarts),
      layerZ: Float32Array.from(this.layerZs),
      limitEvents: this.limitEvents,
      settings: this.settings,
      meta: {
        lineCount: this.lineNo,
        byteLength: this.byteBase,
        layerSource: this.usingComments ? 'comments' : 'z-height',
        retractions: this.retractions,
        unretractions: this.unretractions,
        zHops: this.zHops,
        arcs: this.arcs,
        units: modeOf(this.unitsSeen, 'mm', 'inch') as 'mm' | 'inch' | 'mixed',
        extrusionMode: modeOf(this.eModesSeen, 'absolute', 'relative') as 'absolute' | 'relative' | 'mixed',
        commandCounts: counts,
        featureLabelsSeen: [...this.featureLabels],
        parseMs: Date.now() - this.t0,
      },
    };
  }

  // ------------------------------------------------------------------
  // line scanning

  private parseNumber(b: Uint8Array, i: number, e: number): number {
    while (i < e && (b[i] === 32 || b[i] === 9)) i++;
    let neg = false;
    if (b[i] === 45) {
      neg = true;
      i++;
    } else if (b[i] === 43) i++;
    let int = 0;
    let digits = 0;
    while (i < e) {
      const c = b[i];
      if (c < 48 || c > 57) break;
      int = int * 10 + (c - 48);
      i++;
      digits++;
    }
    let v = int;
    if (i < e && b[i] === 46) {
      i++;
      let frac = 0;
      let scale = 1;
      while (i < e) {
        const c = b[i];
        if (c < 48 || c > 57) break;
        if (scale < 1e15) {
          frac = frac * 10 + (c - 48);
          scale *= 10;
        }
        i++;
        digits++;
      }
      v += frac / scale;
    }
    this.numEnd = i;
    if (digits === 0) return NaN;
    if (i < e && (b[i] === 101 || b[i] === 69) && i + 1 < e && ((b[i + 1] >= 48 && b[i + 1] <= 57) || b[i + 1] === 45)) {
      // exponent (rare)
      let j = i + 1;
      let eneg = false;
      if (b[j] === 45) {
        eneg = true;
        j++;
      }
      let ex = 0;
      while (j < e && b[j] >= 48 && b[j] <= 57) ex = ex * 10 + (b[j++] - 48);
      v *= Math.pow(10, eneg ? -ex : ex);
      this.numEnd = j;
    }
    return neg ? -v : v;
  }

  private parseLine(b: Uint8Array, s: number, e: number, byteOffset: number) {
    if (e > s && b[e - 1] === 13) e--;
    let i = s;
    let cmdLetter = 0;
    let cmdNum = 0;
    this.mask = 0;
    while (i < e) {
      let c = b[i];
      if (c === 59) {
        // ';' comment
        this.handleComment(b, i + 1, e);
        break;
      }
      if (c === 40) {
        // '(' comment ')'
        while (i < e && b[i] !== 41) i++;
        i++;
        continue;
      }
      if (c === 42) break; // '*' checksum
      if (c >= 97 && c <= 122) c -= 32;
      if (c >= 65 && c <= 90) {
        const v = this.parseNumber(b, i + 1, e);
        if (Number.isNaN(v)) {
          // non-numeric word: Klipper macro / host command; ignore the line
          if (cmdLetter === 0) return;
          // bare axis letter (e.g. "G28 X"): record it with value 0
          if (i + 1 >= e || b[i + 1] === 32 || b[i + 1] === 9 || b[i + 1] === 59) {
            this.params[c - 65] = 0;
            this.mask |= 1 << (c - 65);
          }
          i++;
          while (i < e && b[i] !== 32 && b[i] !== 9) i++;
          continue;
        }
        if (cmdLetter === 0 && (c === 71 || c === 77 || c === 84)) {
          cmdLetter = c;
          cmdNum = v;
          if (c === 77 && (v === 117 || v === 118 || v === 23 || v === 28 || v === 30)) {
            // message / filename commands carry free text
            break;
          }
        } else if (c !== 78) {
          const l = c - 65;
          this.params[l] = v;
          this.mask |= 1 << l;
        }
        i = this.numEnd;
        continue;
      }
      i++;
    }
    if (cmdLetter) this.execute(cmdLetter, cmdNum, byteOffset);
  }

  private has(l: number) {
    return (this.mask & (1 << l)) !== 0;
  }

  private execute(letter: number, num: number, off: number) {
    const key = letter * 100000 + Math.round(num * 10);
    this.commandCounts.set(key, (this.commandCounts.get(key) ?? 0) + 1);
    if (letter === 71) {
      switch (num) {
        case 0:
        case 1:
          this.linear(off);
          return;
        case 2:
        case 3:
          this.arc(num === 2, off);
          return;
        case 4:
          this.dwell(off);
          return;
        case 10:
          if (!this.has(L_P) && !this.has(L_L)) this.firmwareRetract(true, off);
          return;
        case 11:
          this.firmwareRetract(false, off);
          return;
        case 20:
          this.unit = 25.4;
          this.unitsSeen.add('inch');
          return;
        case 21:
          this.unit = 1;
          this.unitsSeen.add('mm');
          return;
        case 28:
          this.home(off);
          return;
        case 90:
          this.relAll = false;
          return;
        case 91:
          this.relAll = true;
          return;
        case 92:
          this.setPosition();
          return;
      }
    } else if (letter === 77) {
      const p = this.params;
      switch (num) {
        case 82:
          this.relE = false;
          this.eModesSeen.add('absolute');
          return;
        case 83:
          this.relE = true;
          this.eModesSeen.add('relative');
          return;
        case 104:
        case 109:
          if (this.has(L_S) && p[L_S] > 0 && this.settings.nozzleTemp === undefined) this.settings.nozzleTemp = p[L_S];
          return;
        case 140:
        case 190:
          if (this.has(L_S) && p[L_S] > 0 && this.settings.bedTemp === undefined) this.settings.bedTemp = p[L_S];
          return;
        case 201:
        case 203:
        case 204:
        case 205: {
          const values: LimitEvent['values'] = {};
          const names = ['X', 'Y', 'Z', 'E', 'P', 'R', 'T', 'S', 'J'] as const;
          for (const nm of names) {
            const l = nm.charCodeAt(0) - 65;
            if (this.has(l)) values[nm] = p[l];
          }
          this.limitEvents.push({ moveIndex: this.n, code: num, values });
          return;
        }
      }
    }
  }

  // ------------------------------------------------------------------
  // motion

  private resolveTarget(): [number, number, number, number] {
    const p = this.params;
    const u = this.unit;
    let x = this.px,
      y = this.py,
      z = this.pz;
    if (this.has(L_X)) x = this.relAll ? this.px + p[L_X] * u : p[L_X] * u + this.ox;
    if (this.has(L_Y)) y = this.relAll ? this.py + p[L_Y] * u : p[L_Y] * u + this.oy;
    if (this.has(L_Z)) z = this.relAll ? this.pz + p[L_Z] * u : p[L_Z] * u + this.oz;
    let de = 0;
    if (this.has(L_E)) {
      const ev = p[L_E] * u;
      if (this.relAll || this.relE) {
        de = ev;
        this.ePos += ev;
      } else {
        de = ev - this.ePos;
        this.ePos = ev;
      }
    }
    if (this.has(L_F) && p[L_F] > 0) this.feed = (p[L_F] * u) / 60;
    return [x, y, z, de];
  }

  private linear(off: number) {
    const [x, y, z, de] = this.resolveTarget();
    this.addMove(x, y, z, de, 0, off);
  }

  private arc(clockwise: boolean, off: number) {
    const p = this.params;
    const u = this.unit;
    const sx = this.px,
      sy = this.py,
      sz = this.pz;
    const [x, y, z, de] = this.resolveTarget();
    let cx: number, cy: number;
    if (this.has(L_I) || this.has(L_J)) {
      cx = sx + (this.has(L_I) ? p[L_I] * u : 0);
      cy = sy + (this.has(L_J) ? p[L_J] * u : 0);
    } else if (this.has(L_R)) {
      // Marlin's R-form centre computation
      const r = p[L_R] * u;
      const dx = x - sx,
        dy = y - sy;
      const d = Math.hypot(dx, dy);
      if (d === 0) {
        this.addMove(x, y, z, de, 0, off);
        return;
      }
      const sgn = clockwise !== r < 0 ? -1 : 1;
      const len = d / 2;
      const h2 = (r - len) * (r + len);
      const h = h2 >= 0 ? Math.sqrt(h2) : 0;
      cx = sx + dx / 2 + sgn * h * (-dy / d);
      cy = sy + dy / 2 + sgn * h * (dx / d);
    } else {
      this.addMove(x, y, z, de, 0, off);
      return;
    }
    const r = Math.hypot(sx - cx, sy - cy);
    const a0 = Math.atan2(sy - cy, sx - cx);
    const a1 = Math.atan2(y - cy, x - cx);
    let sweep = a1 - a0;
    const closed = Math.hypot(x - sx, y - sy) < 1e-6;
    if (clockwise) {
      if (sweep >= -1e-9) sweep -= 2 * Math.PI;
    } else if (sweep <= 1e-9) sweep += 2 * Math.PI;
    if (!closed && Math.abs(Math.abs(sweep) - 2 * Math.PI) < 1e-9) sweep = 0;
    const arcLen = Math.abs(sweep) * r;
    if (r < 1e-9 || arcLen < 1e-9) {
      this.addMove(x, y, z, de, 0, off);
      return;
    }
    this.arcs++;
    const segs = Math.max(1, Math.ceil(arcLen / this.arcSeg), Math.ceil(Math.abs(sweep) / (Math.PI / 18)));
    for (let k = 1; k <= segs; k++) {
      const t = k / segs;
      if (k === segs) {
        this.addMove(x, y, z, de / segs, F_ARC, off);
      } else {
        const a = a0 + sweep * t;
        this.addMove(cx + r * Math.cos(a), cy + r * Math.sin(a), sz + (z - sz) * t, de / segs, F_ARC, off);
      }
    }
  }

  private dwell(off: number) {
    const p = this.params;
    let sec = 0;
    if (this.has(L_P)) sec = p[L_P] / 1000;
    else if (this.has(L_S)) sec = p[L_S];
    if (sec <= 0) return;
    this.dwellIdx.push(this.n);
    this.dwellSec.push(sec);
    this.pushRaw(this.px, this.py, this.pz, 0, F_DWELL, off);
  }

  private firmwareRetract(retract: boolean, off: number) {
    if (retract) {
      this.retractions++;
      this.retracted = true;
      this.pushRaw(this.px, this.py, this.pz, 0, F_RETRACT | F_FWRETRACT, off);
    } else {
      this.unretractions++;
      this.retracted = false;
      this.pushRaw(this.px, this.py, this.pz, 0, F_UNRETRACT | F_FWRETRACT, off);
    }
  }

  private home(off: number) {
    const any = this.has(L_X) || this.has(L_Y) || this.has(L_Z);
    let x = this.px,
      y = this.py,
      z = this.pz;
    if (!any || this.has(L_X)) {
      x = 0;
      this.ox = 0;
    }
    if (!any || this.has(L_Y)) {
      y = 0;
      this.oy = 0;
    }
    if (!any || this.has(L_Z)) {
      z = 0;
      this.oz = 0;
    }
    this.pushRaw(x, y, z, 0, F_HOME, off);
  }

  private setPosition() {
    const p = this.params;
    const u = this.unit;
    const any = this.has(L_X) || this.has(L_Y) || this.has(L_Z) || this.has(L_E);
    if (!any || this.has(L_X)) this.ox = this.px - (this.has(L_X) ? p[L_X] * u : 0);
    if (!any || this.has(L_Y)) this.oy = this.py - (this.has(L_Y) ? p[L_Y] * u : 0);
    if (!any || this.has(L_Z)) this.oz = this.pz - (this.has(L_Z) ? p[L_Z] * u : 0);
    if (!any || this.has(L_E)) this.ePos = this.has(L_E) ? p[L_E] * u : 0;
  }

  private addMove(x: number, y: number, z: number, de: number, extraFlags: number, off: number) {
    const dx = x - this.px,
      dy = y - this.py,
      dz = z - this.pz;
    const moved = dx * dx + dy * dy + dz * dz > 1e-12;
    if (!moved && Math.abs(de) < 1e-9) {
      return; // feedrate-only line, or no-op
    }
    let flags = extraFlags;
    if (moved) {
      if (de > 1e-9) flags |= F_EXTRUDE;
      else {
        flags |= F_TRAVEL;
        if (de < -1e-9) flags |= F_RETRACT; // wipe-while-retracting
      }
    } else if (de < 0) flags |= F_RETRACT;
    else flags |= F_UNRETRACT;

    if (flags & F_RETRACT) {
      if (!this.retracted) this.retractions++;
      this.retracted = true;
    } else if (flags & F_UNRETRACT) {
      if (this.retracted) this.unretractions++;
      this.retracted = false;
    } else if (flags & F_EXTRUDE) {
      this.retracted = false;
    }

    // z-hop: a non-extruding Z rise that is later lowered back before extruding
    if (!(flags & F_EXTRUDE) && moved) {
      if (dz > 1e-6 && Number.isNaN(this.hopBaseZ)) this.hopBaseZ = this.pz;
      else if (dz < -1e-6 && !Number.isNaN(this.hopBaseZ)) {
        if (z <= this.hopBaseZ + 1e-4) this.zHops++;
        this.hopBaseZ = NaN;
      }
    } else if (flags & F_EXTRUDE) this.hopBaseZ = NaN;

    // layer detection
    if (flags & F_EXTRUDE && (dx !== 0 || dy !== 0)) {
      if (!this.layerHasExtrusion) {
        this.layerHasExtrusion = true;
        this.layerZ = z;
        this.layerZs[this.layerZs.length - 1] = z;
      } else if (!this.usingComments && Math.abs(z - this.layerZ) > 1e-4) {
        this.layerStarts.push(this.lastExtrudeIdx + 1);
        this.layerZs.push(z);
        this.layerZ = z;
      }
      this.lastExtrudeIdx = this.n;
    }

    this.pushRaw(x, y, z, de, flags, off);
  }

  private pushRaw(x: number, y: number, z: number, de: number, flags: number, off: number) {
    if (this.n >= this.cap) this.allocate(this.cap * 2);
    const i = this.n;
    if (i === 0) {
      this.pos[0] = this.px;
      this.pos[1] = this.py;
      this.pos[2] = this.pz;
    }
    this.pos[3 * i + 3] = x;
    this.pos[3 * i + 4] = y;
    this.pos[3 * i + 5] = z;
    this.eArr[i] = de;
    this.feedArr[i] = this.feed;
    this.flagArr[i] = flags;
    this.featArr[i] = this.feature;
    this.lineArr[i] = this.lineNo;
    this.offArr[i] = off;
    this.px = x;
    this.py = y;
    this.pz = z;
    this.n++;
  }

  // ------------------------------------------------------------------
  // comments

  private onLayerComment() {
    if (!this.usingComments) {
      // First slicer layer marker: everything before it (start G-code, purge line)
      // becomes part of the first layer and z-based boundaries are discarded.
      this.usingComments = true;
      this.layerStarts = [0];
      this.layerZs = [NaN];
      this.layerHasExtrusion = false;
      return;
    }
    if (this.layerHasExtrusion) {
      this.layerStarts.push(this.n);
      this.layerZs.push(NaN);
      this.layerHasExtrusion = false;
    }
  }

  private setFeature(label: string) {
    const l = label.trim();
    if (this.featureLabels.size < 64) this.featureLabels.add(l);
    this.feature = mapFeatureLabel(l);
  }

  private handleComment(b: Uint8Array, s: number, e: number) {
    while (s < e && (b[s] === 32 || b[s] === 9)) s++;
    if (s >= e) return;
    const end = Math.min(e, s + 240);
    let str = '';
    for (let i = s; i < end; i++) str += String.fromCharCode(b[i]);
    str = str.trimEnd();

    const c0 = str.charCodeAt(0);
    // fast paths for the most common slicer annotations
    if (c0 === 84 /* T */ && str.startsWith('TYPE:')) return this.setFeature(str.slice(5));
    if (c0 === 70 /* F */ && str.startsWith('FEATURE:')) return this.setFeature(str.slice(8));
    if (c0 === 76 /* L */) {
      if (str.startsWith('LAYER_CHANGE') || /^LAYER:\s*-?\d+\s*$/.test(str)) return this.onLayerComment();
    }
    if (c0 === 102 /* f */ && str.startsWith('feature ')) return this.setFeature(str.slice(8));
    if (c0 === 108 /* l */ && /^layer \d+, Z ?=/.test(str)) return this.onLayerComment();
    if (str.startsWith('WIDTH:') || str.startsWith('HEIGHT:') || str.startsWith('Z:')) return;
    this.handleSettingComment(str);
  }

  private handleSettingComment(str: string) {
    const st = this.settings;
    const gen = /generated (?:by|with) (.+?)(?: on | at |$)/i.exec(str);
    if (gen && st.slicer === undefined) {
      st.slicer = gen[1].trim();
      return;
    }
    let key: string;
    let val: string;
    const kv = /^([A-Za-z][\w ()[\]\-./]*?)\s*[=:]\s*(.*)$/.exec(str);
    if (kv) {
      key = kv[1];
      val = kv[2];
    } else {
      const s3d = /^([A-Za-z]\w*),(.*)$/.exec(str); // Simplify3D "layerHeight,0.2"
      if (!s3d) return;
      key = s3d[1];
      val = s3d[2];
    }
    const k = key.toLowerCase().replace(/\s+/g, '_');
    const num = () => firstNumber(val);
    const setNum = (field: keyof SlicerSettings, v: number | undefined) => {
      if (v !== undefined && Number.isFinite(v) && st[field] === undefined) (st as Record<string, unknown>)[field] = v;
    };
    const setStr = (field: keyof SlicerSettings, v: string) => {
      if (v && st[field] === undefined) (st as Record<string, unknown>)[field] = v.trim();
    };
    switch (k) {
      case 'filament_diameter':
      case 'filamentdiameters':
      case 'material_diameter':
        return setNum('filamentDiameter', num());
      case 'nozzle_diameter':
      case 'extruderdiameter':
      case 'machine_nozzle_size':
        return setNum('nozzleDiameter', num());
      case 'layer_height':
      case 'layerheight':
        return setNum('layerHeight', num());
      case 'first_layer_height':
      case 'initial_layer_print_height':
      case 'firstlayerheightpercentage':
        if (k === 'firstlayerheightpercentage') return;
        return setNum('firstLayerHeight', num());
      case 'temperature':
      case 'nozzle_temperature':
        return setNum('nozzleTemp', num());
      case 'bed_temperature':
      case 'hot_plate_temp':
        return setNum('bedTemp', num());
      case 'filament_density':
        return setNum('filamentDensity', num());
      case 'filament_cost':
        return setNum('filamentCostPerKg', num());
      case 'filament_type':
        return setStr('filamentType', val.split(';')[0]);
      case 'printer_model':
      case 'printer_settings_id':
      case 'machine_name':
        return setStr('printer', val);
      case 'flavor':
        return setStr('flavor', val);
      case 'time':
        return setNum('slicerTimeSeconds', num());
      case 'estimated_printing_time_(normal_mode)':
      case 'total_estimated_time':
      case 'model_printing_time':
        return setNum('slicerTimeSeconds', parseDuration(val));
      case 'filament_used_[mm]':
        return setNum('slicerFilamentMm', num());
      case 'filament_used': {
        // Cura: "Filament used: 1.2345m"
        const v = num();
        if (v !== undefined && /m\s*$/.test(val) && !/mm\s*$/.test(val)) setNum('slicerFilamentMm', v * 1000);
        return;
      }
    }
  }
}

/** Parse a complete G-code string (convenience wrapper). */
export function parseGcode(text: string, opts?: ParserOptions): ParsedGcode {
  const p = new GcodeParser(opts);
  p.pushText(text);
  return p.finish();
}

export { F_EXTRUDE, F_TRAVEL, F_RETRACT, F_UNRETRACT, F_ARC, F_DWELL, F_HOME };
