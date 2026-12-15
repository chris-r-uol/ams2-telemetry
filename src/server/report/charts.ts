/**
 * The report's charts, drawn as inline SVG so the page prints the same everywhere and
 * needs nothing loaded. Colours follow the dashboard: blue for your laps, green for
 * flat out and the best lap, orange for braking, grey for a reference.
 */
import type { CornerInsight } from '../../shared/analysis/session.ts';
import type { Corner } from '../../shared/analysis/corners.ts';
import {
  formatLapTime,
  pressureIn,
  pressureLabel,
  speedIn,
  speedLabel,
  temperatureIn,
  temperatureLabel,
  type Units,
} from '../../shared/format.ts';
import type { LapSummary, Quad } from '../../shared/model/types.ts';
import type { StintAnalysis } from '../analysis-service.ts';
import { isClean, type ReportData, type ReportLap } from './data.ts';

export const COLOURS = {
  ink: '#0b0b0b',
  ink2: '#52514e',
  muted: '#66655f',
  grid: '#e1e0d9',
  axis: '#c3c2b7',
  wash: '#f3f2ee',
  wash2: '#e9e8e3',
  lap: '#2a78d6',
  lapWash: 'rgba(42,120,214,0.12)',
  ref: '#898781',
  throttle: '#1baf7a',
  brake: '#eb6834',
  coast: '#c9c7bf',
  warning: '#fab219',
  good: '#0ca30c',
  bad: '#d03b3b',
  badWash: 'rgba(208,59,59,0.14)',
  purple: '#7a3ed6',
} as const;
const C = COLOURS;
const WHEELS = ['FL', 'FR', 'RL', 'RR'] as const;
const WHEEL_COLOURS = [C.brake, C.warning, C.lap, C.throttle] as const;

// ---------- drawing helpers ----------

export const esc = (s: string | number) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const n1 = (v: number) => (Number.isFinite(v) ? v.toFixed(1) : '0');

export const lin =
  (d0: number, d1: number, r0: number, r1: number) =>
  (v: number): number =>
    d1 === d0 ? (r0 + r1) / 2 : r0 + ((v - d0) / (d1 - d0)) * (r1 - r0);

interface TextOptions {
  size?: number;
  fill?: string;
  anchor?: 'start' | 'middle' | 'end';
  weight?: number;
  baseline?: 'middle' | 'hanging';
}

function text(x: number, y: number, s: string, o: TextOptions = {}): string {
  return `<text x="${n1(x)}" y="${n1(y)}" font-size="${o.size ?? 10}" fill="${o.fill ?? C.muted}" text-anchor="${o.anchor ?? 'start'}"${
    o.weight ? ` font-weight="${o.weight}"` : ''
  }${o.baseline ? ` dominant-baseline="${o.baseline}"` : ''}>${esc(s)}</text>`;
}

function line(x1: number, y1: number, x2: number, y2: number, stroke: string, width = 1, dash = ''): string {
  return `<line x1="${n1(x1)}" y1="${n1(y1)}" x2="${n1(x2)}" y2="${n1(y2)}" stroke="${stroke}" stroke-width="${width}"${
    dash ? ` stroke-dasharray="${dash}"` : ''
  }/>`;
}

function path(points: [number, number][], stroke: string, width: number): string {
  if (points.length < 2) return '';
  const d = points.map((p, i) => `${i ? 'L' : 'M'}${n1(p[0])},${n1(p[1])}`).join('');
  return `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="${width}" stroke-linejoin="round" stroke-linecap="round"/>`;
}

function rect(x: number, y: number, w: number, h: number, fill: string, extra = ''): string {
  return `<rect x="${n1(x)}" y="${n1(y)}" width="${n1(Math.max(0, w))}" height="${n1(Math.max(0, h))}" fill="${fill}"${extra}/>`;
}

const svg = (w: number, h: number, body: string, label: string) =>
  `<svg viewBox="0 0 ${w} ${Math.round(h)}" width="100%" role="img" aria-label="${esc(label)}">${body}</svg>`;

/**
 * Round numbers for an axis: about `count` steps of 1, 2 or 5 times a power of ten. With
 * `cover`, the first and last tick reach past `lo` and `hi`, so the axis can span the ticks.
 */
export function niceTicks(lo: number, hi: number, count = 5, cover = false): number[] {
  if (!(hi > lo)) return cover ? [lo - 1, lo + 1] : [lo];
  const raw = (hi - lo) / count;
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * power).find((s) => s >= raw) ?? raw;
  const first = cover ? Math.floor(lo / step + 1e-9) : Math.ceil(lo / step - 1e-9);
  const last = cover ? Math.ceil(hi / step - 1e-9) : Math.floor(hi / step + 1e-9);
  const ticks: number[] = [];
  for (let i = first; i <= last; i++) ticks.push(Number((i * step).toPrecision(12)));
  return ticks;
}

/** Positions in the lap list worth labelling along a lap axis: the first, the last and every few between. */
export function lapTicks(laps: readonly unknown[]): number[] {
  const n = laps.length;
  if (n <= 12) return laps.map((_, i) => i);
  const step = [2, 5, 10, 20, 25, 50, 100, 200, 500].find((s) => n / s <= 7) ?? Math.ceil(n / 7);
  const out = [0];
  for (let i = step - 1; i < n - 1; i += step) if (i - out[out.length - 1] >= step / 2) out.push(i);
  if (n - 1 - out[out.length - 1] >= step / 3) out.push(n - 1);
  else out[out.length - 1] = n - 1;
  return out;
}

/** A lap-time axis label: 1:39, or 1:39.5 between whole seconds. */
function seconds(v: number): string {
  const whole = Math.abs(v - Math.round(v)) < 1e-6;
  const s = whole ? String(Math.round(v % 60)).padStart(2, '0') : (v % 60).toFixed(1).padStart(4, '0');
  return v >= 60 ? `${Math.floor(v / 60)}:${s}` : `${whole ? Math.round(v) : v.toFixed(1)}s`;
}

/** The range lap times are drawn over: clean laps, with a little room. Slower laps go off the top. */
function lapRange(times: number[]): [number, number] {
  const sorted = [...times].sort((a, b) => a - b);
  const lo = sorted[0];
  const p90 = sorted[Math.floor((sorted.length - 1) * 0.9)];
  const hi = Math.max(lo + 2, Math.min(p90 + 1, lo * 1.06));
  return [Math.floor(lo), Math.ceil(hi)];
}

// ---------- lap by lap ----------

export function lapTimeChart(data: ReportData, locale?: string): string {
  const { laps, stints, stops, breaks } = data;
  const W = 680,
    H = 300,
    m = { l: 46, r: 12, t: 24, b: 30 };
  const timed = laps.filter((l) => l.lapTime !== null);
  if (timed.length === 0) return '';
  const [lo, hi] = lapRange((data.clean.length ? data.clean : timed).map((l) => l.lapTime!));
  const x = lin(-0.5, laps.length - 0.5, m.l, W - m.r);
  const y = lin(lo, hi, H - m.b, m.t);
  const index = new Map(laps.map((l, i) => [l, i]));
  const pitLaps = new Set(stops.flatMap((s) => [s.inLap, s.outLap]));
  const bestLap = data.insights?.bestLap?.lap ?? null;
  let b = '';

  stints.forEach((s, i) => {
    const x0 = x(s.first - 0.5),
      x1 = x(s.last + 0.5);
    if (i % 2 === 0) b += rect(x0, m.t, x1 - x0, H - m.b - m.t, C.wash);
    if (stints.length > 1 && x1 - x0 > 34) b += text((x0 + x1) / 2, m.t - 9, `Stint ${s.id}`, { anchor: 'middle', size: 9 });
  });
  for (const v of niceTicks(lo, hi, 6)) {
    b += line(m.l, y(v), W - m.r, y(v), C.grid);
    b += text(m.l - 6, y(v), seconds(v), { anchor: 'end', baseline: 'middle' });
  }
  for (const br of breaks) {
    const xb = x(br.index - 0.5);
    b += line(xb, m.t, xb, H - m.b, C.ink2, 1.2, '4 3');
    const label = xb > W - 140 ? { anchor: 'end' as const, x: xb - 4 } : { anchor: 'start' as const, x: xb + 4 };
    b += text(label.x, H - m.b - 22, 'Break, resumed', { size: 9, fill: C.ink2, anchor: label.anchor });
    b += text(label.x, H - m.b - 11, shortDate(br.resumedAt, locale), { size: 9, fill: C.ink2, anchor: label.anchor });
  }
  for (const s of stints) {
    if (s.typicalLap === null) continue;
    b += line(x(s.first - 0.4), y(s.typicalLap), x(s.last + 0.4), y(s.typicalLap), C.ref, 1.5, '5 3');
  }
  for (const s of stints) {
    const points = laps
      .slice(s.first, s.last + 1)
      .filter((l) => isClean(l) && l.lapTime! <= hi)
      .map((l): [number, number] => [x(index.get(l)!), y(l.lapTime!)]);
    b += path(points, C.lap, 1.2);
  }
  for (const l of laps) {
    const cx = x(index.get(l)!);
    if (pitLaps.has(l.lap)) {
      b += `<path d="M${n1(cx - 3.5)},${m.t + 2}L${n1(cx + 3.5)},${m.t + 2}L${n1(cx)},${m.t + 8}Z" fill="${C.ink2}"/>`;
      continue;
    }
    if (l.lapTime === null) continue;
    const over = l.lapTime > hi;
    const cy = y(Math.min(hi, l.lapTime));
    if (l.lap === bestLap && isClean(l)) {
      b += `<circle cx="${n1(cx)}" cy="${n1(cy)}" r="4.5" fill="${C.good}" stroke="#fff" stroke-width="1.5"/>`;
      const above = cy > H - m.b - 18;
      b += text(cx, above ? cy - 9 : cy + 15, formatLapTime(l.lapTime), { anchor: 'middle', size: 9.5, fill: C.good, weight: 650 });
    } else if (isClean(l) && !over) {
      b += `<circle cx="${n1(cx)}" cy="${n1(cy)}" r="2.6" fill="${C.lap}"/>`;
    } else {
      b += `<circle cx="${n1(cx)}" cy="${n1(over ? m.t + 12 : cy)}" r="2.6" fill="#fff" stroke="${C.lap}" stroke-width="1.2"/>`;
    }
  }
  for (const i of lapTicks(laps)) b += text(x(i), H - m.b + 13, String(laps[i].lap), { anchor: 'middle' });
  b += text((m.l + W - m.r) / 2, H - 3, 'Lap', { anchor: 'middle' });
  return svg(W, H, b, 'Lap times through the session, by stint');
}

export function shortDate(at: number, locale?: string): string {
  return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(at);
}

// ---------- the running order ----------

/** Lead over the car behind when in front, or time behind the car ahead, seconds, at the end of a lap. */
export function leadAt(lap: LapSummary): number | null {
  const c = lap.context;
  if (!c || c.position <= 0) return null;
  if (c.position === 1) return c.gapBehind;
  return c.gapAhead === null ? null : -c.gapAhead;
}

export function gapChart(data: ReportData): string {
  const { laps } = data;
  const W = 680,
    H = 200,
    m = { l: 46, r: 12, t: 14, b: 30 };
  const values = laps.map(leadAt);
  const known = values.filter((v): v is number => v !== null);
  if (known.length < 2) return '';
  const top = Math.max(5, ...known);
  const bottom = Math.min(-5, ...known);
  const ticks = niceTicks(bottom, top, 6, true);
  const x = lin(-0.5, laps.length - 0.5, m.l, W - m.r);
  const y = lin(Math.min(bottom, ticks[0]), Math.max(top, ticks[ticks.length - 1]), H - m.b, m.t);
  const pitLaps = new Set(data.stops.flatMap((s) => [s.inLap, s.outLap]));
  let b = '';
  for (const v of ticks) {
    b += line(m.l, y(v), W - m.r, y(v), v === 0 ? C.axis : C.grid, v === 0 ? 1.2 : 1);
    b += text(m.l - 6, y(v), `${v > 0 ? '+' : ''}${v} s`, { anchor: 'end', baseline: 'middle' });
  }
  const bw = Math.max(1.5, (x(1) - x(0)) * 0.7);
  values.forEach((v, i) => {
    if (v === null) return;
    const y0 = y(0),
      y1 = y(v);
    b += rect(x(i) - bw / 2, Math.min(y0, y1), bw, Math.abs(y1 - y0), v >= 0 ? C.lap : C.bad, pitLaps.has(laps[i].lap) ? ' opacity="0.45"' : '');
  });
  for (const br of data.breaks) b += line(x(br.index - 0.5), m.t, x(br.index - 0.5), H - m.b, C.ink2, 1.2, '4 3');
  for (const i of lapTicks(laps)) b += text(x(i), H - m.b + 13, String(laps[i].lap), { anchor: 'middle' });
  b += text((m.l + W - m.r) / 2, H - 3, 'Lap', { anchor: 'middle' });
  return svg(W, H, b, 'Gap to the car behind when in front, or to the car ahead, at the end of each lap');
}

export function positionChart(data: ReportData): string {
  const { laps } = data;
  const W = 680,
    H = 170,
    m = { l: 46, r: 12, t: 12, b: 30 };
  const positions = laps.map((l) => (l.context && l.context.position > 0 ? l.context.position : null));
  const known = positions.filter((p): p is number => p !== null);
  if (known.length < 2) return '';
  const worst = Math.max(...known);
  const x = lin(-0.5, laps.length - 0.5, m.l, W - m.r);
  const y = lin(1, Math.max(2, worst), m.t, H - m.b);
  let b = '';
  for (const p of niceTicks(1, Math.max(2, worst), Math.min(6, worst))) {
    if (p < 1 || !Number.isInteger(p)) continue;
    b += line(m.l, y(p), W - m.r, y(p), C.grid);
    b += text(m.l - 6, y(p), `P${p}`, { anchor: 'end', baseline: 'middle' });
  }
  const points: [number, number][] = [];
  positions.forEach((p, i) => {
    if (p === null) return;
    if (points.length) points.push([x(i - 0.5), points[points.length - 1][1]]);
    points.push([x(i - 0.5), y(p)], [x(i + 0.5), y(p)]);
  });
  b += path(points, C.lap, 2);
  for (const i of lapTicks(laps)) b += text(x(i), H - m.b + 13, String(laps[i].lap), { anchor: 'middle' });
  b += text((m.l + W - m.r) / 2, H - 3, 'Lap', { anchor: 'middle' });
  return svg(W, H, b, 'Position at the end of each lap');
}

// ---------- stints and conditions ----------

export function stintPaceChart(data: ReportData): string {
  const stints = data.stints.filter((s) => s.typicalLap !== null);
  if (stints.length === 0) return '';
  const W = 330,
    H = 170,
    m = { l: 42, r: 8, t: 10, b: 30 };
  const times = stints.flatMap((s) => data.laps.slice(s.first, s.last + 1).filter(isClean).map((l) => l.lapTime!));
  const [lo, hi] = lapRange(times);
  const x = lin(0.5, stints.length + 0.5, m.l, W - m.r);
  const y = lin(lo, hi, H - m.b, m.t);
  const bestLap = data.insights?.bestLap?.lap ?? null;
  let b = '';
  for (const v of niceTicks(lo, hi, 5)) {
    b += line(m.l, y(v), W - m.r, y(v), C.grid);
    b += text(m.l - 5, y(v), seconds(v), { anchor: 'end', baseline: 'middle' });
  }
  const spread = Math.min(26, ((W - m.l - m.r) / stints.length) * 0.35);
  stints.forEach((s, i) => {
    const cx = x(i + 1);
    data.laps
      .slice(s.first, s.last + 1)
      .filter(isClean)
      .forEach((l, j) => {
        const jitter = ((j % 5) - 2) * (spread / 5);
        const fill = l.lap === bestLap ? C.good : C.lap;
        b += `<circle cx="${n1(cx + jitter)}" cy="${n1(y(Math.min(hi, l.lapTime!)))}" r="2.4" fill="${fill}" opacity="0.8"/>`;
      });
    b += line(cx - spread * 0.8, y(s.typicalLap!), cx + spread * 0.8, y(s.typicalLap!), C.ink, 2);
    b += text(cx, H - m.b + 13, stints.length > 6 ? String(s.id) : `Stint ${s.id}`, { anchor: 'middle' });
  });
  b += text(m.l, H - 3, 'Dots: clean laps. Bar: typical lap.', { size: 9 });
  return svg(W, H, b, 'Clean lap times in each stint, with the typical lap');
}

export function conditionsChart(data: ReportData, units: Units): string {
  const { laps } = data;
  const rows = laps.map((l) => l.context ?? null);
  const known = rows.filter((c) => c !== null && (c.airC !== 0 || c.trackC !== 0));
  if (known.length < 2) return '';
  const W = 330,
    H = 150,
    m = { l: 36, r: 8, t: 12, b: 30 };
  const temp = (c: number) => temperatureIn(c, units.temperature);
  const values = known.flatMap((c) => [temp(c!.airC), temp(c!.trackC)]);
  const ticks = niceTicks(Math.min(...values) - 1, Math.max(...values) + 1, 4, true);
  const x = lin(-0.5, laps.length - 0.5, m.l, W - m.r);
  const y = lin(ticks[0], ticks[ticks.length - 1], H - m.b, m.t);
  let b = '';
  for (const v of ticks) {
    b += line(m.l, y(v), W - m.r, y(v), C.grid);
    b += text(m.l - 5, y(v), `${v}°`, { anchor: 'end', baseline: 'middle' });
  }
  const series = (key: 'airC' | 'trackC') =>
    rows.flatMap((c, i): [number, number][] => (c && (c.airC !== 0 || c.trackC !== 0) ? [[x(i), y(temp(c[key]))]] : []));
  const track = series('trackC'),
    air = series('airC');
  b += path(track, C.brake, 1.6);
  b += path(air, C.lap, 1.6);
  const above = track[0][1] <= air[0][1];
  b += text(track[0][0] + 2, track[0][1] + (above ? -6 : 13), 'Track', { size: 9, fill: C.brake, weight: 650 });
  b += text(air[0][0] + 2, air[0][1] + (above ? 13 : -6), 'Air', { size: 9, fill: C.lap, weight: 650 });
  for (const br of data.breaks) b += line(x(br.index - 0.5), m.t, x(br.index - 0.5), H - m.b, C.ink2, 1, '4 3');
  for (const i of lapTicks(laps).filter((_, k, all) => all.length <= 5 || k % 2 === 0 || k === all.length - 1)) {
    b += text(x(i), H - m.b + 13, String(laps[i].lap), { anchor: 'middle' });
  }
  b += text((m.l + W - m.r) / 2, H - 3, `Lap · ${temperatureLabel(units.temperature)}`, { anchor: 'middle' });
  return svg(W, H, b, 'Air and track temperature by lap');
}

// ---------- the best lap ----------

export function trackMap(best: ReportLap, corners: readonly Corner[], units: Units, mirror: boolean): string {
  const W = 400,
    pad = 30;
  const n = Math.min(best.x.length, best.z.length);
  if (n < 10) return '';
  const xs = best.x.slice(0, n),
    zs = best.z.slice(0, n);
  const minX = Math.min(...xs),
    maxX = Math.max(...xs),
    minZ = Math.min(...zs),
    maxZ = Math.max(...zs);
  const span = Math.max(maxX - minX, (maxZ - minZ) * 0.8, 1);
  const k = (W - 2 * pad) / span;
  const width = (maxX - minX) * k;
  const H = Math.round((maxZ - minZ) * k + 2 * pad);
  const left = (W - width) / 2;
  // As the dashboard draws it: world x across, z up the page, and flipped if you've said it looks mirrored.
  const pts = xs.map((px, i): [number, number] => {
    const sx = (px - minX) * k;
    return [left + (mirror ? width - sx : sx), pad + (maxZ - zs[i]) * k];
  });
  const state = (i: number) => (best.brake[i] > 0.1 ? 'brake' : best.throttle[i] >= 0.95 ? 'throttle' : 'coast');
  const colour = { brake: C.brake, throttle: C.throttle, coast: C.coast };
  let b = path(pts, C.wash2, 9);
  let from = 0;
  for (let i = 1; i <= n; i++) {
    if (i === n || state(i) !== state(from)) {
      b += path(pts.slice(from, Math.min(i, n - 1) + 1), colour[state(from)], 4.2);
      from = i;
    }
  }
  // Each label starts on the outside of its corner, then is pushed clear of the others and of the track.
  const labels = corners.map((corner) => {
    const i = Math.max(0, Math.min(n - 1, Math.round(corner.apex / best.step)));
    const [ax, az] = pts[i];
    const [bx, bz] = pts[Math.min(n - 1, i + 4)],
      [cx, cz] = pts[Math.max(0, i - 4)];
    const tx = bx - cx,
      tz = bz - cz,
      tl = Math.hypot(tx, tz) || 1;
    // Which way the line bends on the page, so a mirrored map still gets its labels outside.
    // Screen y points down: the left of the direction of travel is (tz, -tx), and outside a right-hander is its left.
    const bendsRight = (ax - cx) * (bz - az) - (az - cz) * (bx - ax) > 0;
    const outside: [number, number] = bendsRight ? [tz / tl, -tx / tl] : [-tz / tl, tx / tl];
    const speed = Math.round(speedIn(best.speed[i], units.speed));
    return { name: corner.name, speed, ax, az, x: ax + outside[0] * 20, y: az + outside[1] * 20 };
  });
  const bw = 26,
    bh = 24;
  for (let it = 0; it < 200; it++) {
    for (const a of labels) {
      for (const o of labels) {
        if (a === o) continue;
        const dx = a.x - o.x,
          dy = a.y - o.y;
        if (Math.abs(dx) < bw && Math.abs(dy) < bh) {
          const d = Math.hypot(dx, dy) || 1;
          a.x += (dx / d) * 0.8;
          a.y += (dy / d) * 0.8;
        }
      }
      for (let j = 0; j < n; j += 3) {
        const dx = a.x - pts[j][0],
          dy = a.y - pts[j][1];
        if (Math.abs(dx) < bw / 2 + 5 && Math.abs(dy) < bh / 2 + 5) {
          const d = Math.hypot(dx, dy) || 1;
          a.x += (dx / d) * 0.6;
          a.y += (dy / d) * 0.6;
        }
      }
      a.x = Math.max(bw / 2, Math.min(W - bw / 2, a.x));
      a.y = Math.max(bh / 2, Math.min(H - bh / 2, a.y));
    }
  }
  for (const l of labels) if (Math.hypot(l.x - l.ax, l.y - l.az) > 16) b += line(l.ax, l.az, l.x, l.y, C.axis, 0.8);
  for (const l of labels) {
    b += `<circle cx="${n1(l.ax)}" cy="${n1(l.az)}" r="2.2" fill="${C.ink}"/>`;
    b += text(l.x, l.y - 5, l.name, { anchor: 'middle', baseline: 'middle', size: 10, fill: C.ink, weight: 700 });
    b += text(l.x, l.y + 6, String(l.speed), { anchor: 'middle', baseline: 'middle', size: 8.5 });
  }
  // The start/finish line, and an arrow for the direction of travel.
  const [sx, sz] = pts[0],
    [nx, nz] = pts[Math.min(n - 1, 8)];
  const ang = Math.atan2(nz - sz, nx - sx);
  b += line(sx + Math.sin(ang) * 9, sz - Math.cos(ang) * 9, sx - Math.sin(ang) * 9, sz + Math.cos(ang) * 9, C.ink, 2.5);
  const ax = sx + Math.cos(ang) * 22,
    az = sz + Math.sin(ang) * 22;
  const tip = (a: number, r: number) => `${n1(ax + Math.cos(a) * r)},${n1(az + Math.sin(a) * r)}`;
  b += `<path d="M${tip(ang, 6)}L${tip(ang + 2.5, 6)}L${tip(ang - 2.5, 6)}Z" fill="${C.ink}"/>`;
  return svg(W, H, b, 'Track map of the best lap, coloured by pedal');
}

/** Corner names along the top of a distance chart, on two rows where they'd touch. */
function cornerBands(corners: readonly Corner[], x: (d: number) => number, top: number, bottom: number, names: boolean): string {
  let b = '';
  for (const c of corners) b += rect(x(c.entry), top, x(c.exit) - x(c.entry), bottom - top, C.wash);
  if (!names) return b;
  let lastX = -99,
    row = 0;
  for (const c of corners) {
    const lx = x(c.apex);
    row = lx - lastX < 20 ? 1 - row : 0;
    lastX = lx;
    b += text(lx, top - 6 - row * 11, c.name, { anchor: 'middle', size: 9.5, fill: C.ink, weight: 700 });
  }
  return b;
}

function distanceTicks(length: number, x: (d: number) => number, y: number): string {
  let b = '';
  for (const d of niceTicks(0, length, 6)) b += text(x(d), y, d ? `${d / 1000} km` : '0', { anchor: 'middle' });
  return b;
}

export function speedChart(best: ReportLap, typical: ReportLap | null, corners: readonly Corner[], units: Units): string {
  const W = 680,
    H = 250,
    m = { l: 46, r: 12, t: 32, b: 22 };
  const length = best.d[best.d.length - 1];
  const sp = (v: number) => speedIn(v, units.speed);
  const values = [...best.speed, ...(typical?.speed ?? [])].map(sp);
  const ticks = niceTicks(Math.min(...values) * 0.95, Math.max(...values) * 1.02, 5, true);
  const x = lin(0, length, m.l, W - m.r);
  const y = lin(ticks[0], ticks[ticks.length - 1], H - m.b, m.t);
  let b = cornerBands(corners, x, m.t, H - m.b, true);
  for (const v of ticks) {
    b += line(m.l, y(v), W - m.r, y(v), C.grid);
    b += text(m.l - 6, y(v), String(v), { anchor: 'end', baseline: 'middle' });
  }
  b += text(m.l - 6, y(ticks[ticks.length - 1]) - 12, speedLabel(units.speed), { anchor: 'end', size: 9 });
  const trace = (lap: ReportLap) => lap.d.filter((_, i) => i % 2 === 0).map((d, j): [number, number] => [x(d), y(sp(lap.speed[j * 2]))]);
  if (typical) b += path(trace(typical), C.ref, 2.6);
  b += path(trace(best), C.lap, 1.4);
  b += distanceTicks(length, x, H - m.b + 13);
  return svg(W, H, b, 'Speed along the lap: the best lap over a typical lap');
}

/** Time a typical lap gives away to the best, along the lap, and how much of it is in the corners. */
export function lapDelta(best: ReportLap, typical: ReportLap, corners: readonly Corner[]): { delta: number[]; inCorners: number } {
  const n = Math.min(best.t.length, typical.t.length);
  const delta = Array.from({ length: n }, (_, i) => typical.t[i] - best.t[i]);
  let inCorners = 0;
  for (let i = 1; i < n; i++) {
    const d = best.d[i];
    if (corners.some((c) => d >= c.entry && d <= c.exit)) inCorners += delta[i] - delta[i - 1];
  }
  return { delta, inCorners };
}

export function deltaChart(best: ReportLap, typical: ReportLap, corners: readonly Corner[]): string {
  const W = 680,
    H = 150,
    m = { l: 46, r: 12, t: 12, b: 22 };
  const { delta } = lapDelta(best, typical, corners);
  const n = delta.length;
  if (n < 2) return '';
  const ticks = niceTicks(Math.min(0, ...delta), Math.max(0.5, ...delta), 4, true);
  const x = lin(0, best.d[n - 1], m.l, W - m.r);
  const y = lin(ticks[0], ticks[ticks.length - 1], H - m.b, m.t);
  let b = cornerBands(corners, x, m.t, H - m.b, false);
  for (const v of ticks) {
    b += line(m.l, y(v), W - m.r, y(v), v === 0 ? C.axis : C.grid, v === 0 ? 1.2 : 1);
    b += text(m.l - 6, y(v), `${v > 0 ? '+' : ''}${Number(v.toFixed(2))} s`, { anchor: 'end', baseline: 'middle' });
  }
  const pts: [number, number][] = [];
  for (let i = 0; i < n; i += 2) pts.push([x(best.d[i]), y(delta[i])]);
  const area = `M${n1(pts[0][0])},${n1(y(0))}${pts.map((p) => `L${n1(p[0])},${n1(p[1])}`).join('')}L${n1(pts[pts.length - 1][0])},${n1(y(0))}Z`;
  b += `<path d="${area}" fill="${C.badWash}"/>`;
  b += path(pts, C.bad, 1.5);
  const end = pts[pts.length - 1];
  const final = delta[n - 1];
  b += text(end[0] - 4, end[1] - 6, `${final >= 0 ? '+' : ''}${final.toFixed(2)} s`, { anchor: 'end', size: 9.5, fill: C.bad, weight: 650 });
  b += distanceTicks(best.d[n - 1], x, H - m.b + 13);
  return svg(W, H, b, 'Time the typical lap lost to the best lap, along the lap');
}

// ---------- corners ----------

export function cornerLossChart(corners: readonly CornerInsight[], units: Units): string {
  if (corners.length === 0) return '';
  const W = 680,
    rowH = corners.length > 14 ? 17 : corners.length > 9 ? 19 : 24,
    m = { l: 150, r: 60, t: 4, b: 6 };
  const rows = corners.map((c) => ({
    name: c.corner.name,
    dir: c.corner.direction,
    loss: Math.max(0, c.meanTime - c.bestTime),
    min: speedIn(c.corner.minSpeed, units.speed),
  }));
  const H = m.t + m.b + rows.length * rowH;
  const max = Math.max(0.01, ...rows.map((r) => r.loss));
  const x = lin(0, max, m.l, W - m.r);
  let b = '';
  rows.forEach((r, i) => {
    const yy = m.t + i * rowH;
    const dir = r.dir === 'left' ? 'Left, ' : r.dir === 'right' ? 'Right, ' : '';
    b += text(8, yy + rowH / 2, r.name, { baseline: 'middle', size: 11, fill: C.ink, weight: 700 });
    b += text(42, yy + rowH / 2, `${dir}${Math.round(r.min)} ${speedLabel(units.speed)}`, { baseline: 'middle', size: 9.5 });
    const worst = r.loss === max;
    b += rect(m.l, yy + rowH * 0.2, x(r.loss) - m.l, rowH * 0.6, worst ? C.bad : C.lap, ` rx="2" opacity="${worst ? 0.9 : 0.75}"`);
    b += text(x(r.loss) + 6, yy + rowH / 2, `${r.loss.toFixed(2)} s`, { baseline: 'middle', size: 10, fill: C.ink, weight: 600 });
  });
  return svg(W, H, b, 'Average time lost in each corner against your best run through it');
}

// ---------- tyres ----------

type WheelKey = 'tyreTempAvg' | 'tyrePressureAvg';

/** Each wheel's lap average through the session, leaving out pit laps, broken at every stint. */
export function wheelChart(data: ReportData, key: WheelKey, units: Units): string {
  const { laps } = data;
  const pitLaps = new Set(data.stops.flatMap((s) => [s.inLap, s.outLap]));
  const convert = (v: number) => (key === 'tyreTempAvg' ? temperatureIn(v, units.temperature) : pressureIn(v, units.pressure));
  const used = (l: LapSummary) => !pitLaps.has(l.lap) && l.kind !== 'out' && l[key].every((v) => v > 0);
  const values = laps.filter(used).flatMap((l) => l[key].map(convert));
  if (values.length < 8) return '';
  const W = 680,
    H = 175,
    m = { l: 46, r: 40, t: 22, b: 30 };
  const lo = Math.min(...values),
    hi = Math.max(...values);
  const pad = Math.max((hi - lo) * 0.1, key === 'tyreTempAvg' ? 2 : 0.2);
  const ticks = niceTicks(lo - pad, hi + pad, 5, true);
  const x = lin(-0.5, laps.length - 0.5, m.l, W - m.r);
  const y = lin(ticks[0], ticks[ticks.length - 1], H - m.b, m.t);
  const unit = key === 'tyreTempAvg' ? temperatureLabel(units.temperature) : pressureLabel(units.pressure);
  let b = '';
  for (const v of ticks) {
    b += line(m.l, y(v), W - m.r, y(v), C.grid);
    b += text(m.l - 6, y(v), String(Number(v.toFixed(2))), { anchor: 'end', baseline: 'middle' });
  }
  b += text(m.l - 6, m.t - 12, unit, { anchor: 'end', size: 9 });
  const stintOf = (i: number) => data.stints.find((s) => i >= s.first && i <= s.last)?.id ?? 0;
  const ends: { w: string; colour: string; y: number }[] = [];
  WHEELS.forEach((w, k) => {
    let segment: [number, number][] = [];
    let lastStint = -1,
      lastY = 0;
    laps.forEach((l, i) => {
      if (!used(l) || stintOf(i) !== lastStint) {
        b += path(segment, WHEEL_COLOURS[k], 1.5);
        segment = [];
        lastStint = used(l) ? stintOf(i) : -1;
      }
      if (!used(l)) return;
      lastY = y(convert(l[key][k]));
      segment.push([x(i), lastY]);
    });
    b += path(segment, WHEEL_COLOURS[k], 1.5);
    ends.push({ w, colour: WHEEL_COLOURS[k], y: lastY });
  });
  ends.sort((a, c) => a.y - c.y);
  for (let i = 1; i < ends.length; i++) ends[i].y = Math.max(ends[i].y, ends[i - 1].y + 10);
  for (const e of ends) b += text(W - m.r + 6, e.y, e.w, { baseline: 'middle', size: 9, fill: e.colour, weight: 700 });
  for (const i of lapTicks(laps)) b += text(x(i), H - m.b + 13, String(laps[i].lap), { anchor: 'middle' });
  b += text((m.l + W - m.r) / 2, H - 3, 'Lap', { anchor: 'middle' });
  return svg(W, H, b, key === 'tyreTempAvg' ? 'Tyre temperatures through each lap' : 'Tyre pressures through each lap');
}

/** One stint's four tyres: average temperature and pressure, shaded from cool to hot. */
export function tyreGrid(stint: StintAnalysis, units: Units, range: [number, number]): string {
  if (!stint.tyreTemp || !stint.tyrePressure) return '';
  const temps = stint.tyreTemp as Quad;
  const pressures = stint.tyrePressure as Quad;
  const heat = (t: number) => {
    const k = Math.max(0, Math.min(1, (t - range[0]) / Math.max(1, range[1] - range[0])));
    const mix = (a: number, b: number) => Math.round(a + k * (b - a));
    return `rgb(${mix(253, 217)},${mix(236, 89)},${mix(214, 38)})`;
  };
  const decimals = units.pressure === 'bar' ? 2 : units.pressure === 'kpa' ? 0 : 1;
  const cell = (w: number) => {
    const k = (temps[w] - range[0]) / Math.max(1, range[1] - range[0]);
    return `<div class="tyre" style="background:${heat(temps[w])};color:${k > 0.65 ? '#fff' : C.ink}"><b>${Math.round(
      temperatureIn(temps[w], units.temperature),
    )}°</b><span>${pressureIn(pressures[w], units.pressure).toFixed(decimals)} ${esc(pressureLabel(units.pressure))}</span></div>`;
  };
  const first = stint.laps[0],
    last = stint.laps[stint.laps.length - 1];
  return `<div class="tyres"><p class="tyres-title">Stint ${stint.id} <span>laps ${first}${last !== first ? `–${last}` : ''}</span></p><div class="tyre-grid">${cell(
    0,
  )}${cell(1)}${cell(2)}${cell(3)}</div></div>`;
}
