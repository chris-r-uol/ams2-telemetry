/**
 * Everything a session report shows, gathered from the saved session: its laps, the
 * coaching analysis, its stints, and the best and a typical lap's traces.
 *
 * Laps saved before the app kept the race around each lap (position, gaps, weather,
 * pit stops) still make a report: those parts are left out, and pit stops are found
 * from the in and out laps instead.
 */
import type { SessionInsights } from '../../shared/analysis/session.ts';
import type { Corner } from '../../shared/analysis/corners.ts';
import type { LapSummary, SessionMeta } from '../../shared/model/types.ts';
import type { AnalysisService, StintAnalysis } from '../analysis-service.ts';

/** A lap's trace on the analysis's distance grid: what the report draws. */
export interface ReportLap {
  lap: number;
  lapTime: number;
  step: number;
  d: number[];
  t: number[];
  speed: number[];
  throttle: number[];
  brake: number[];
  x: number[];
  z: number[];
}

export interface PitStop {
  /** The lap you came in on, and the lap you went back out on. */
  inLap: number;
  outLap: number;
  /** When the in lap began, ms since the epoch. */
  startedAt: number;
  /** Time in the pit lane and stood still in it, seconds. Null on laps saved before stops were timed. */
  lane: number | null;
  stationary: number | null;
  fuelAdded: number | null;
  tyresChanged: number | null;
  /** Place in the running order at the end of the out lap. */
  positionOut: number | null;
  /** The in and out laps together, against two typical laps, seconds. */
  timeLost: number | null;
}

/** The session was paused (or saved and loaded again) between two laps. */
export interface SessionBreak {
  /** Position in the lap list of the first lap after the break. */
  index: number;
  resumedAt: number;
  /** How long the break lasted, ms. */
  length: number;
}

export interface ReportData {
  session: SessionMeta;
  laps: LapSummary[];
  /** Complete, valid flying laps. */
  clean: LapSummary[];
  insights: SessionInsights | null;
  corners: Corner[];
  stints: StintAnalysis[];
  best: ReportLap | null;
  /** The median clean lap, to set the best lap against. Needs three clean laps. */
  typical: ReportLap | null;
  stops: PitStop[];
  breaks: SessionBreak[];
  /** Best time in each sector, leaving out sectors run through the pit lane or from a standing start. */
  bestSectors: [number | null, number | null, number | null];
  /** A race with the running order saved: position, gaps and the result are shown. */
  race: boolean;
  /** Laps saved with the weather. */
  weather: boolean;
}

/** Time between laps that isn't driving, before it counts as a break in the session, ms. */
const BREAK_MS = 10 * 60 * 1000;
/** A stop is time in the pit lane: less than this is a lap that brushed the pit entry, seconds. */
const STOP_LANE = 3;

export const isClean = (lap: LapSummary) => lap.valid && lap.kind === 'flying' && lap.lapTime !== null;

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Pit stops from the time each lap spent in the pit lane, or from the in and out laps when that wasn't saved. */
export function findPitStops(laps: readonly LapSummary[]): PitStop[] {
  const typical = median(laps.filter(isClean).map((l) => l.lapTime!));
  const lost = (group: LapSummary[]) => {
    if (typical === null || group.some((l) => l.lapTime === null)) return null;
    const total = group.reduce((sum, l) => sum + l.lapTime!, 0);
    return total - typical * group.length;
  };
  const stops: PitStop[] = [];
  const timed = laps.some((l) => l.context);
  for (let i = 0; i < laps.length; i++) {
    const lap = laps[i];
    if (timed) {
      if (!lap.context || lap.context.pitLane <= 0) continue;
      // A stop that crosses the line is split across two laps: put it back together.
      const group = [lap];
      while (i + 1 < laps.length && (laps[i + 1].context?.pitLane ?? 0) > 0 && laps[i + 1].lap === laps[i].lap + 1) {
        group.push(laps[++i]);
      }
      const lane = group.reduce((sum, l) => sum + l.context!.pitLane, 0);
      if (lane < STOP_LANE) continue;
      // The stop ended on the lap it began: the out lap is the next one.
      const out = group.length > 1 ? group[group.length - 1] : laps[i + 1];
      const pair = out && out !== group[group.length - 1] ? [...group, out] : group;
      stops.push({
        inLap: lap.lap,
        outLap: out?.lap ?? lap.lap,
        startedAt: lap.startedAt,
        lane,
        stationary: group.reduce((sum, l) => sum + l.context!.pitStationary, 0),
        fuelAdded: group.reduce((sum, l) => sum + l.context!.fuelAdded, 0),
        tyresChanged: Math.max(...group.map((l) => l.context!.tyresChanged)),
        positionOut: (out ?? lap).context?.position || null,
        timeLost: out ? lost(pair) : null,
      });
      continue;
    }
    // No timing: an in lap with a lap after it. When the line is in the pit lane, the lap
    // after is labelled an in lap too, as the car was still in the lane when it began.
    if (lap.kind !== 'in' || i + 1 >= laps.length || laps[i + 1].lap !== lap.lap + 1) continue;
    const out = laps[i + 1];
    if (i === 0 && lap.lapTime !== null && typical !== null && lap.lapTime < typical * 1.05) continue;
    stops.push({
      inLap: lap.lap,
      outLap: out.lap,
      startedAt: lap.startedAt,
      lane: null,
      stationary: null,
      fuelAdded: null,
      tyresChanged: null,
      positionOut: null,
      timeLost: lost([lap, out]),
    });
    i++;
  }
  return stops;
}

/** Long gaps between laps: the game paused, or the session saved and carried on another time. */
export function findBreaks(laps: readonly LapSummary[]): SessionBreak[] {
  const breaks: SessionBreak[] = [];
  for (let i = 1; i < laps.length; i++) {
    const prev = laps[i - 1];
    const ended = prev.startedAt + (prev.lapTime ?? 0) * 1000;
    const length = laps[i].startedAt - ended;
    if (length > BREAK_MS) breaks.push({ index: i, resumedAt: laps[i].startedAt, length });
  }
  return breaks;
}

/**
 * The best time in each sector. The sector that holds the pit lane on an in or out lap,
 * and the first sector of a lap that didn't start at speed, aren't counted.
 */
export function bestSectorTimes(laps: readonly LapSummary[], stops: readonly PitStop[]): [number | null, number | null, number | null] {
  const inLaps = new Set(stops.map((s) => s.inLap));
  const outLaps = new Set(stops.map((s) => s.outLap));
  return [0, 1, 2].map((k) => {
    const times = laps
      .filter((l) => l.valid && l.kind !== 'partial' && !(k === 2 && inLaps.has(l.lap)) && !(k === 0 && outLaps.has(l.lap)))
      .filter((l) => !(k === 0 && l.kind === 'out'))
      .map((l) => l.sectors[k])
      .filter((v): v is number => v !== null && v > 0);
    return times.length ? Math.min(...times) : null;
  }) as [number | null, number | null, number | null];
}

function reportLap(analysis: AnalysisService, id: string, summary: LapSummary): ReportLap | null {
  const lap = analysis.lap(id, summary.lap);
  if (!lap || summary.lapTime === null) return null;
  const r = lap.resampled;
  return {
    lap: summary.lap,
    lapTime: summary.lapTime,
    step: r.step,
    d: r.d,
    t: r.t,
    speed: r.speed,
    throttle: r.throttle,
    brake: r.brake,
    x: r.x,
    z: r.z,
  };
}

export function reportData(analysis: AnalysisService, id: string): ReportData | null {
  const session = analysis.session(id);
  if (!session) return null;
  const laps = session.laps;
  const clean = laps.filter(isClean);
  const insights = clean.length ? (analysis.insights(id) ?? null) : null;
  const stints = analysis.stints(id)?.stints ?? [];
  const bestSummary = insights?.insights.bestLap ? laps.find((l) => l.lap === insights.insights.bestLap!.lap && isClean(l)) : undefined;
  const byTime = [...clean].sort((a, b) => a.lapTime! - b.lapTime!);
  const typicalSummary = byTime.length >= 3 ? byTime[(byTime.length - 1) >> 1] : undefined;
  const stops = findPitStops(laps);
  const withContext = laps.filter((l) => l.context);
  return {
    session,
    laps,
    clean,
    insights: insights?.insights ?? null,
    corners: insights?.corners ?? [],
    stints,
    best: bestSummary ? reportLap(analysis, id, bestSummary) : null,
    typical: typicalSummary && typicalSummary !== bestSummary ? reportLap(analysis, id, typicalSummary) : null,
    stops,
    breaks: findBreaks(laps),
    bestSectors: bestSectorTimes(laps, stops),
    race: session.sessionType === 'race' && withContext.some((l) => l.context!.position > 0 && l.context!.cars > 1),
    weather: withContext.some((l) => l.context!.airC !== 0 || l.context!.trackC !== 0),
  };
}
